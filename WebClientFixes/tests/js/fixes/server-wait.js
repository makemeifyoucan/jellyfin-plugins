// ================================================================== server-wait
'use strict';
const { appliedCount, appliedDetails, filmItem, hidePage, jellyfinPlayback, setup, SCRIPT_FIXES, shiftClock, songItem, test, THEME_PLAY, transcoded, until, viewEvent, wait } = require('../shared');

// The server's answer to a fetch: a status, 0 for a failure, or 'silence' for none at all.
const fetched = status => (status === 'silence' ? new Promise(() => {}) : status ? Promise.resolve({ status, ok: status < 400 }) : Promise.reject(new TypeError('Failed to fetch')));

// hls.js's segment loader as 1.6.16 has it (src/utils/xhr-loader.ts), its requests answered by answer(url): a status.
// Its fragment loader hands it a policy with the retries taken out (loader/fragment-loader.ts). now(): the page's clock.
function hlsWith(answer, now = () => performance.now()) {
    const asked = [];
    class XhrLoader {
        load(context, options, callbacks) {
            Object.assign(this, { context, options, callbacks, retries: 0, stats: { loaded: 0, loading: { start: now(), end: 0 } } });
            this.loadInternal();
        }
        loadInternal() {
            const url = this.context.url;
            asked.push(url);
            this.request = setTimeout(() => {
                const code = answer(url), policy = this.options.loadPolicy.errorRetry;
                if (code === 'silence') { // nothing in the ten seconds the first byte has
                    this.request = setTimeout(() => this.loadtimeout(), 10000);
                } else if (code >= 200 && code < 300 && now() - this.stats.loading.start > this.options.loadPolicy.maxLoadTimeMs) {
                    this.loadtimeout(); // as its first byte comes: the time all of it has is counted from there
                } else if (code >= 200 && code < 300) {
                    this.callbacks.onSuccess({ code });
                } else if (policy && policy.shouldRetry(policy, this.retries, false, { url, code })) {
                    const delay = Math.min((policy.backoff === 'linear' ? 1 : 2 ** this.retries) * policy.retryDelayMs, policy.maxRetryDelayMs);
                    this.retries++;
                    this.request = setTimeout(() => this.loadInternal(), delay);
                } else if (this.callbacks) {
                    this.callbacks.onError({ code });
                }
            }, 1);
        }
        loadtimeout() { if (this.callbacks) { this.abort(); this.callbacks.onTimeout(); } }
        abort() { clearTimeout(this.request); }
        destroy() { this.abort(); this.callbacks = null; }
    }
    return { Hls: { DefaultConfig: { loader: XhrLoader, fLoader: undefined } }, asked };
}
const SEGMENT = 'http://srv/videos/f1/hls1/main/12.mp4?api_key=k';
// A film playing through hls.js (the player's _hlsPlayer), and its next segment asked for as hls.js's fragment loader
// does. heard: what jellyfin-web would hear of it. opts.before(t): just before. opts.playlist: a playlist's request
// instead, of that type (its loader's context, loader/playlist-loader.ts), 'level' or 'manifest'. next(): the next segment.
async function segmentAsked(answer, opts = {}) {
    const hls = hlsWith(answer, () => t.w.performance.now()), t = await playing([200], { film: true, fixes: opts.fixes }), heard = [];
    t.w.Hls = hls.Hls;
    // Its stopLoad destroys the loaders, and its startLoad asks with new ones, as it does by itself after a timeout
    // (stream-controller.ts, error-controller.ts).
    const config = Object.assign({}, hls.Hls.DefaultConfig), made = [];
    const load = () => {
        const loader = new ((opts.playlist ? config.pLoader : config.fLoader) || config.loader)(config);
        made.push(loader);
        ask(loader);
    };
    const hlsPlayer = t.video._hlsPlayer = { config, started: [], stopped: 0, destroy() {}, stopLoad() { this.stopped++; made[made.length - 1].destroy(); }, startLoad(at) { this.started.push(at); load(); } };
    if (opts.before) { opts.before(t); }
    const ask = loader => loader.load(Object.assign({ url: opts.url || SEGMENT }, opts.playlist ? { type: opts.playlist } : { frag: {} }), { loadPolicy: { maxLoadTimeMs: 120000, errorRetry: null, timeoutRetry: null } }, { onSuccess: () => heard.push('loaded'), onError: e => heard.push('error ' + e.code), onTimeout: () => { heard.push('timeout'); load(); } });
    load();
    return { t, w: t.w, heard, loader: made[0], hls: hlsPlayer, asked: hls.asked, next: load };
}

test('server-wait', async check => {
    // A restart as a segment is asked for: no answer, then Cloudflare's for a server that is down,
    // then 503, then the segment, with no error on the way.
    const answers = [0, 521, 503, 200], s = await segmentAsked(() => answers.shift());
    await wait(10000);
    check('hls: the segment waits for the server, jellyfin-web hearing no error', s.heard.join() === 'loaded' && s.asked.length === 4, s.heard.join() + ' ' + s.asked.length);
    check('hls: counted once', appliedCount(s.w, 'server-wait') === 1, appliedCount(s.w, 'server-wait'));
});
test('server-wait', async check => {
    // A long restart: asked every two seconds, until Stop ends hls.js.
    const s = await segmentAsked(() => 503);
    await wait(600500);
    const asked = s.asked.length;
    s.loader.destroy();
    await wait(10000);
    check('hls: still waiting after ten minutes, asking every two seconds', !s.heard.length && asked > 290 && asked < 310, s.heard.join() + ' ' + asked);
    check('hls: a Stop ends the wait', s.asked.length === asked, s.asked.length - asked);
});
test('server-wait', async check => {
    // The server away for longer than hls.js gives a segment (120 s, from its first try on).
    let status = 503;
    const s = await segmentAsked(() => status);
    await wait(180000);
    status = 200;
    await wait(3000);
    check('hls: a segment waited for longer than it may take to come is loaded at the first answer', s.heard.join() === 'loaded', s.heard.join());
});
test('server-wait', async check => {
    // The server stopping ends a conversion first, and answers 500 for the segment asked for: asked for once more.
    const answers = [500, 0, 500, 503, 200], s = await segmentAsked(() => answers.shift());
    await wait(10000);
    check('hls: a segment refused as the server stops is waited for', s.heard.join() === 'loaded' && s.asked.length === 5 && appliedCount(s.w, 'server-wait') === 1, s.heard.join() + ' ' + s.asked.length);
});
test('server-wait', async check => {
    // Failures that aren't the server's being away, other servers' addresses, a stream that hasn't started (its play is
    // still Jellyfin's to refuse) and other players' are Jellyfin's.
    // (what the server refuses once it is there is told to playbackManager too, and counted: 'refused', below)
    for (const [name, code, tries, opts, told = 0] of [
        ['a conversion that failed', 500, 2, {}, 1], ['a segment that is gone', 404, 2, {}, 1],
        ['another server', 503, 1, { url: 'http://elsewhere/hls/1.ts' }],
        ['a stream still loading', 503, 1, { before: t => { t.video.streamInfo.started = false; } }],
        ['an hls.js that isn\'t the player\'s', 503, 1, { before: t => { t.video._hlsPlayer = { config: {}, destroy() {} }; } }]
    ]) {
        const s = await segmentAsked(() => code, opts);
        await wait(5000);
        check('hls: ' + name + ': Jellyfin hears of it', s.heard.join() === 'error ' + code && s.asked.length === tries && appliedCount(s.w, 'server-wait') === told, s.heard.join() + ' ' + s.asked.length);
    }
});
test('server-wait', async check => {
    // A loader someone else gave hls.js, for its segments or its playlists, stays.
    for (const name of ['fLoader', 'pLoader']) {
        const hls = hlsWith(() => 200), theirs = function () {};
        hls.Hls.DefaultConfig[name] = theirs;
        const { w } = await setup(['server-wait']);
        w.Hls = hls.Hls;
        check('hls: another ' + name + ' is left alone', hls.Hls.DefaultConfig[name] === theirs && !w.__webClientFixes.failed.length);
    }
});

// jellyfin-web 12.4's playback (jellyfinPlayback) with a song, or opts.film a film, at 1:00 of its three minutes, and what
// the server answers for its address: a status, 0 for a refusal, or 'silence'. opts.from: the film's resume point, in seconds.
async function playing(answers, opts = {}) {
    const asked = [], notes = [];
    const t = await jellyfinPlayback(opts.fixes || ['server-wait'], {
        players: opts.players,
        before: win => {
            win.Dashboard = { alert: text => notes.push(text) };
            win.fetch = (url, init = {}) => {
                asked.push(Object.assign({ url }, init));
                let status = answers.length > 1 ? answers.shift() : answers[0];
                if (typeof status === 'function') { status = status(); }
                if (status === 'silence') { return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('AbortError')))); }
                return fetched(status);
            };
        }
    });
    t.pm.play({ items: [opts.film ? filmItem('film1') : songItem('song1'), songItem('song2')], startPositionTicks: (opts.from || 0) * 10000000 });
    await t.started(0);
    const el = t.lastElement();
    t.media.honorFragment = true; // as browsers do
    if (opts.src) { el.src = opts.src; el.play(); await wait(0); }
    t.media.advance(el, 60);
    const loads = t.media.loads.length;
    return Object.assign(t, { el, asked, notes, reloads: () => t.media.loads.length - loads, heard: () => t.pm.errors.map(e => e.type).join() });
}
test('server-wait', async check => {
    const t = await playing([0, 530, 503, 200]), url = t.el.src;
    t.media.fail(t.el, 2);
    await wait(3000);
    check('element: waits, jellyfin-web hearing no error', !t.heard() && !t.reloads(), t.heard() + ' ' + t.reloads());
    await wait(10000);
    check('element: then plays on from its place, the same stream', !t.heard() && t.reloads() === 1 && t.el.src === url && !t.el.paused && t.el.currentTime === 60 && t.starts() === 1, [t.heard(), t.reloads(), t.el.paused, t.el.currentTime, t.starts()].join());
    check('element: the stream asked for by HEAD, and no more once the server is back', t.asked.length === 4 && t.asked.every(a => a.url === url && a.method === 'HEAD'), t.asked.length);
    check('element: the browser\'s cache doesn\'t answer for the server', t.asked.every(a => a.cache === 'no-store' && a.credentials === 'same-origin'));
    check('element: counted', appliedCount(t.w, 'server-wait') === 1 && / 1:00 /.test(appliedDetails(t.w, 'server-wait')[0]), appliedDetails(t.w, 'server-wait').join());
});
test('server-wait', async check => {
    const t = await playing([503, 200], { film: true });
    t.media.fail(t.el, 2);
    await wait(500);
    t.pm.pause();
    await wait(5000);
    check('element: a film paused meanwhile stays paused, at its place', t.reloads() === 1 && t.el.paused && !t.el.autoplay && t.el.currentTime === 60, [t.reloads(), t.el.paused, t.el.autoplay, t.el.currentTime].join());
});
test('server-wait', async check => {
    // Paused, the page hidden, the server away for the night: after a minute it isn't asked, until the page is shown or
    // the user plays.
    for (const [how, on] of [['the page is shown', t => hidePage(t.w, false)], ['it is played, the page still hidden', t => t.pm.unpause()]]) {
        let status = 503;
        const t = await playing([() => status], { film: true });
        t.pm.pause();
        hidePage(t.w, true);
        t.media.fail(t.el, 2);
        await wait(600000);
        const asked = t.asked.length;
        on(t);
        await wait(5000);
        const again = t.asked.length;
        status = 200;
        await wait(5000);
        check('element: paused on a hidden page, asked for a minute, then no more until ' + how, asked > 25 && asked < 35 && again > 2 && t.reloads() === 1 && t.el.currentTime === 60 && !t.heard(), [asked, again, t.reloads(), t.el.currentTime, t.heard()].join());
    }
    // A video converted on the fly: refused, or its requests swallowed by a connection that died.
    for (const [how, status] of [['refused', 503], ['unanswered', 'silence']]) {
        const t = await segmentAsked(() => status);
        t.t.pm.pause();
        hidePage(t.w, true);
        await wait(600000);
        const before = t.asked.length, stood = t.hls.started.length;
        hidePage(t.w, false);
        await wait(25000);
        check('hls: paused on a hidden page, ' + how + ': asked no more after a minute until it is shown, then from its place', before > 3 && before < 35 && !stood && t.hls.started.join() === '60' && t.asked.length > before + 1 && !/error/.test(t.heard), [before, stood, t.hls.started.join('/'), t.asked.length, t.heard.join('/')].join());
        t.hls.stopLoad();
    }
    // The connection lost for a moment, three times: the film goes on loading, for the user to come back to.
    const answers = [200], blip = await segmentAsked(() => (answers.length > 1 ? answers.shift() : answers[0]));
    blip.t.pm.pause();
    hidePage(blip.w, true);
    for (const lost of [[503, 200], ['silence', 200], [0, 200]]) {
        answers.splice(0, answers.length, ...lost);
        blip.next();
        await wait(58000);
    }
    check('hls: paused on a hidden page, the connection lost for a moment, three times: it goes on loading', blip.heard.join() === 'loaded,loaded,timeout,loaded,loaded' && !blip.hls.started.length, blip.heard.join() + ' ' + blip.hls.started.join('/'));
    // Another server's stream is hls.js's own to go on with.
    const other = await segmentAsked(() => 'silence', { url: 'http://elsewhere/hls/1.ts' });
    other.t.pm.pause();
    hidePage(other.w, true);
    await wait(200000);
    check('hls: paused on a hidden page, another server\'s stream without an answer is left alone', other.asked.length > 15 && !other.hls.stopped, other.asked.length + ' ' + other.hls.stopped);
    other.hls.stopLoad();
    // Loaded again, and refused by a server gone once more: the browser says 4, and a Play then fires no 'play'. It rests
    // all the same, until it is played, which it then does once the server is back, or the page shown.
    for (const how of ['played', 'shown']) {
        let back = 503;
        const again = await playing([() => back], { film: true });
        again.pm.pause();
        hidePage(again.w, true);
        again.media.fails = { [again.el.src]: 4 };
        again.media.fail(again.el, 2);
        await wait(3000);
        back = 200;
        await until(() => again.reloads() === 1, 10000);
        back = 503;
        await wait(120000);
        const minute = again.asked.length;
        await wait(600000);
        const more = again.asked.length - minute;
        again.media.fails = {};
        if (how === 'played') { again.el.play().catch(() => {}); } else { hidePage(again.w, false); }
        await wait(90000);
        const woken = again.asked.length - minute;
        back = 200;
        await wait(4000);
        check('element: paused on a hidden page, its load failed: asked for no more after a minute, until it is ' + how, !more && woken > 40 && woken < 50 && again.reloads() === 2 && again.el.paused === (how === 'shown') && again.el.currentTime === 60 && !again.heard(), [more, woken, again.reloads(), again.el.paused, again.el.currentTime, again.heard()].join());
    }
    // With that error the element is paused, whatever was asked last: a Play or a Pause meanwhile counts, through another
    // failed load too, and a refusal is handed on to Jellyfin, whose retry plays, only for what is to play.
    for (const [how, paused, presses, last = 200] of [
        ['paused, then played', true, ['play']], ['played, then paused', false, ['pause']], ['paused, played and paused', true, ['play', 'pause']],
        ['paused, its stream refused', true, [], 404], ['paused and played, its stream refused', true, ['play'], 404]
    ]) {
        let status = 503;
        const t = await playing([() => status], { film: true }), plays = presses.length ? presses[presses.length - 1] === 'play' : !paused;
        if (paused) { t.pm.pause(); }
        const reload = async loads => { status = 200; await until(() => t.reloads() === loads, 9000); status = 503; await wait(5000); };
        t.media.fails = { [t.el.src]: 4 };
        t.media.fail(t.el, 2);
        await wait(1000);
        await reload(1);
        presses.forEach(press => { const p = t.el[press](); if (p) { p.catch(() => {}); } });
        await reload(2);
        t.media.fails = {};
        status = last;
        await wait(5000);
        check('element: its load failed twice, ' + how, (last === 200 ? t.reloads() === 3 && t.el.paused === !plays && t.el.currentTime === 60 && !t.heard() : !!t.heard() === plays), [t.reloads(), t.el.paused, t.el.currentTime, t.heard()].join());
    }
    // What played goes on being asked for on a hidden page, though the browser paused it: a locked phone's song.
    {
        let status = 503;
        const t = await playing([() => status]);
        hidePage(t.w, true);
        t.media.fails = { [t.el.src]: 4 };
        t.media.fail(t.el, 2);
        await wait(1000);
        status = 200;
        await until(() => t.reloads() === 1, 9000);
        status = 503;
        await wait(200000);
        t.media.fails = {};
        status = 200;
        await wait(3000);
        check('element: a song that played, the page hidden, its load failed: it plays on as soon as the server is back', t.reloads() === 2 && !t.el.paused && !t.heard(), [t.reloads(), t.el.paused, t.heard()].join());
    }
    // A converted film refused between two spells of the server away: the minute starts anew.
    {
        const started = Date.now();
        let last = 0, refused = 0;
        const t = await segmentAsked(() => { last = (Date.now() - started) / 1000; return last > 50 && !refused++ ? 500 : 503; });
        t.t.pm.pause();
        hidePage(t.w, true);
        await wait(300000);
        check('hls: paused on a hidden page, a refusal between two spells: asked for a minute after it', last > 105 && last < 120 && !/error/.test(t.heard), last + ' ' + t.heard.join());
        t.hls.stopLoad();
    }
    // Played as it rests, then paused again before the server is back: it stays paused, and rests again.
    {
        let status = 503;
        const t = await playing([() => status], { film: true });
        t.pm.pause();
        hidePage(t.w, true);
        t.media.fail(t.el, 2);
        await wait(100000);
        const before = t.asked.length;
        t.pm.unpause();
        await wait(5000);
        t.pm.pause();
        await wait(100000);
        const after = t.asked.length - before;
        hidePage(t.w, false);
        status = 200;
        await wait(5000);
        check('element: played as it rests, and paused again: it rests again, and stays paused', after > 1 && after < 6 && t.reloads() === 1 && t.el.paused, [after, t.reloads(), t.el.paused].join());
    }
    // Something that plays is asked for on a hidden page too: a phone's screen is locked meanwhile.
    const locked = await playing([503]);
    hidePage(locked.w, true);
    locked.media.fail(locked.el, 2);
    await wait(60000);
    check('element: a song that played is asked for on a hidden page', locked.asked.length > 25, locked.asked.length);
});
test('server-wait', async check => {
    // The note says that playback goes on by itself: not said of what is paused, which stays so.
    const t = await playing([503], { film: true });
    const s = await segmentAsked(() => 503, { before: a => {
        Object.defineProperty(a.el, 'readyState', { value: 2, configurable: true });
        a.pm.pause();
    } });
    t.pm.pause();
    t.media.fail(t.el, 2);
    await wait(10000);
    check('element: no note while it is paused', !t.notes.length, t.notes.join());
    check('hls: nor for a video converted on the fly', !s.t.notes.length, s.t.notes.join());
    t.pm.unpause(); s.t.pm.unpause();
    await wait(5000);
    check('...but once it is played', t.notes.length === 1 && s.t.notes.length === 1, t.notes.length + ' ' + s.t.notes.length);
    s.loader.destroy();
});
test('server-wait', async check => {
    // With early-pause: the file, loaded again, is refused, which pauses the element. Jellyfin's retry plays on.
    const t = await playing([503, 200], { film: true, fixes: ['server-wait', 'early-pause'] });
    t.pm.getPlayerState(t.video); // as it plays
    t.media.fails = { [t.el.src]: 4 };
    t.media.fail(t.el, 2);
    await until(() => t.pm.changes.length > 0, 30000);
    await wait(1000);
    check('element, with early-pause: a film that played, its file refused once the server is back: Jellyfin\'s retry plays', t.pm.changes.length === 1 && !t.video.paused() && !appliedCount(t.w, 'early-pause'), `${t.pm.changes.length} ${t.video.paused()} ${appliedCount(t.w, 'early-pause')}`);
});
test('server-wait', async check => {
    // The server on another address behind a proxy that wants its cookie (jellyfin-web's includeCorsCredentials).
    const t = await playing([503, 200]);
    t.el.crossOrigin = 'use-credentials';
    t.media.fail(t.el, 2);
    await wait(5000);
    check('element: the server asked with the cookies the element sends', t.reloads() === 1 && t.asked.every(a => a.credentials === 'include'));
});
test('server-wait', async check => {
    // A request on a connection that died without a word.
    const t = await playing(['silence', 200]);
    t.media.fail(t.el, 2);
    await wait(9000);
    const before = t.asked.length;
    await wait(5000);
    check('element: a request without an answer is given up, and the server asked again', before === 1 && t.asked.length === 2 && t.reloads() === 1, before + ' ' + t.asked.length + ' ' + t.reloads());
});
test('server-wait', async check => {
    // A film resumed at 1:40 has it in its address (#t=100), which the browser goes to when told no other place.
    const t = await playing([503, 503, 200], { film: true, from: 100 });
    const fragment = /#t=100$/.test(t.el.src);
    t.media.fail(t.el, 2);
    await wait(500);
    t.pm.seek(0, t.video);
    await wait(10000);
    check('element: taken back to the start while it waits, it goes on from there', fragment && t.reloads() === 1 && t.el.currentTime === 0 && !t.el.paused, fragment + ' ' + t.reloads() + ' ' + t.el.currentTime);
});
test('server-wait', async check => {
    // The server goes away again before the stream has loaded again: the browser says 4, not 2, and pauses it. That isn't
    // the user's pause.
    const t = await playing([503, 200, 503, 503, 200]);
    t.pm.setPlaybackRate(1.5, t.audio);
    t.media.fails = { [t.el.src]: 4 };
    t.media.fail(t.el, 2);
    await until(() => t.reloads() === 1);
    await wait(1000);
    t.media.fails = {};
    const waiting = !t.heard();
    await wait(10000);
    check('element: the server gone again as the stream loads again: waited for once more, and played on from its place', waiting && !t.heard() && t.reloads() === 2 && !t.el.paused && t.el.currentTime === 60 && t.el.playbackRate === 1.5, [waiting, t.heard(), t.reloads(), t.el.paused, t.el.currentTime, t.el.playbackRate].join());
});
test('server-wait', async check => {
    const t = await playing([503, 200]);
    t.media.fails = { [t.el.src]: 4 };
    t.media.fail(t.el, 2);
    await wait(10000);
    check('element: a stream that no longer loads though the server is back: Jellyfin hears of it', t.pm.errors.length === 1 && t.asked.length === 3, t.heard() + ' ' + t.asked.length);
});
test('server-wait', async check => {
    // What loading an element again puts back: the speed, and the audio track where the element has the file's tracks.
    const t = await playing([503, 200], { film: true });
    const tracks = [{ enabled: true }, { enabled: false }];
    t.el.audioTracks = tracks;
    t.video.streamInfo.mediaSource.MediaStreams = [{ Type: 'Video', Index: 0 }, { Type: 'Audio', Index: 1, Codec: 'aac' }, { Type: 'Audio', Index: 2, Codec: 'aac' }];
    t.pm.setPlaybackRate(1.5, t.video);
    t.pm.setAudioStreamIndex(2, t.video);
    await wait(100);
    const chosen = tracks.map(track => track.enabled).join();
    t.media.fail(t.el, 2);
    t.el.addEventListener('emptied', () => { tracks[0].enabled = true; tracks[1].enabled = false; });
    await wait(5000);
    check('element: the speed stays', t.reloads() === 1 && t.el.playbackRate === 1.5, t.reloads() + ' ' + t.el.playbackRate);
    check('element: the audio track stays', chosen === 'false,true' && tracks.map(track => track.enabled).join() === 'false,true', chosen + ' ' + tracks.map(track => track.enabled).join());
});
test('server-wait', async check => {
    // Jellyfin's retry plays: for a stream only it can take up, paused by the user, it waits for their Play.
    const t = await playing([503, 200], { film: true, src: 'http://srv/videos/f1/master.m3u8?api_key=k' });
    t.media.fail(t.el, 2);
    await wait(500);
    t.pm.pause();
    await wait(10000);
    const paused = !t.heard() && t.el.paused;
    t.pm.unpause();
    await wait(1000);
    check('element: paused, a stream that is Jellyfin\'s to take up is handed on at the user\'s Play', paused && t.pm.errors.length === 1, paused + ' ' + t.pm.errors.length);
});
test('server-wait', async check => {
    // The same, the server away again as the user plays it.
    const t = await playing([503, 200, 503, 200], { film: true, src: 'http://srv/videos/f1/master.m3u8?api_key=k' });
    t.media.fail(t.el, 2);
    await wait(500);
    t.pm.pause();
    await wait(10000);
    t.pm.unpause();
    await wait(1000);
    const waiting = !t.heard();
    await wait(5000);
    check('element: played again as the server is away once more: waited for, then handed on', waiting && t.pm.errors.length === 1 && t.asked.length === 4, waiting + ' ' + t.pm.errors.length + ' ' + t.asked.length);
});
test('server-wait', async check => {
    // Handed on to Jellyfin, once.
    for (const [name, answers, opts = {}] of [
        ['the server is there: another failure', [200]],
        ['the stream is gone once the server is back', [503, 404]],
        ['a stream with no places to go to', [503, 200], { before: t => t.media.setSeekable(t.el, []) }],
        ['HLS the browser plays itself', [503, 200], { src: 'http://srv/videos/f1/master.m3u8?api_key=k' }],
        ['a file that can\'t be decoded', [503], { code: 3 }],
        ['another address', [503], { src: 'http://elsewhere/a.mp3' }],
        ['a change of stream under way', [503], { before: t => { t.audio.isChangingStream = true; } }],
        ['a stream still loading', [503], { before: t => { t.audio.streamInfo.started = false; } }],
        ['another plugin\'s player', [503], { players: p => [p.another('otherplayer')] }]
    ]) {
        const t = await playing(answers, opts);
        if (opts.before) { opts.before(t); }
        t.media.fail(t.el, opts.code || 2);
        await wait(2500);
        check('element: ' + name + ': Jellyfin hears of it', t.pm.errors.length === 1 && !appliedCount(t.w, 'server-wait'), t.heard() + ' ' + appliedCount(t.w, 'server-wait'));
    }
});
test('server-wait', async check => {
    // Stopped, or something else played, while it waits.
    for (const [name, meanwhile] of [
        ['Stop', t => t.pm.stop()], ['Next', t => t.pm.nextTrack()], ['a film picked', t => t.pm.play({ items: [filmItem('film2')] })],
        // A stop for the next item only pauses the element, its source left until that item's comes (stop(false)).
        ['a stop for the next item', t => { t.audio.stop = () => { t.el.pause(); return Promise.resolve(); }; t.pm.play({ items: [songItem('song3')] }); }],
        ['a stream change on its way', t => { t.audio.isChangingStream = true; }], ['its address loaded again', t => t.el.load()]
    ]) {
        const t = await playing([503, 503, 200]);
        t.media.fail(t.el, 2);
        await wait(1000);
        meanwhile(t);
        await wait(10000);
        check('element: ' + name + ' while it waits: left alone', !appliedCount(t.w, 'server-wait') && !t.heard() && t.asked.length === 1, [appliedCount(t.w, 'server-wait'), t.heard(), t.asked.length].join());
    }
});

// ---------------------------------------------------------------- playlists, and the note

const NOTE = 'Connection lost. Playback goes on by itself when it is back.';
const TV_LIST = 'http://srv/videos/c1/main.m3u8?api_key=k';
test('server-wait', async check => {
    // A channel's playlist, asked for all the time.
    const answers = [0, 502, 503, 200], s = await segmentAsked(() => answers.shift(), { playlist: 'level', url: TV_LIST });
    await wait(10000);
    check('hls: a playlist waits for the server as a segment does', s.heard.join() === 'loaded' && s.asked.length === 4 && appliedCount(s.w, 'server-wait') === 1, s.heard.join() + ' ' + s.asked.length);
    const first = await segmentAsked(() => 503, { playlist: 'manifest', url: TV_LIST });
    await wait(5000);
    check('hls: the first playlist, asked for before anything plays, is Jellyfin\'s', first.heard.join() === 'error 503' && first.asked.length === 1, first.heard.join() + ' ' + first.asked.length);
});
test('server-wait', async check => {
    // The note: not for a wait nobody sees, once when the picture stands still, and again for another break.
    const playingOn = await segmentAsked(() => 503);
    await wait(20000);
    check('note: none while what is loaded plays on', !playingOn.t.notes.length, playingOn.t.notes.join());
    let status = 503;
    const dry = await segmentAsked(() => status, { before: t => { Object.defineProperty(t.el, 'readyState', { value: 2 }); } });
    await wait(1000);
    const early = dry.t.notes.length;
    await wait(300000);
    check('note: said once the picture stands still, once', !early && dry.t.notes.join('|') === NOTE, early + ' ' + dry.t.notes.join('|'));
    status = 200;
    await wait(3000);
    await wait(120000);
    status = 503;
    dry.loader.load(dry.loader.context, { loadPolicy: { errorRetry: null } }, { onSuccess() {}, onError() {} });
    await wait(5000);
    check('note: said again for another break', dry.t.notes.length === 2, dry.t.notes.length);
    dry.loader.destroy();
    playingOn.loader.destroy();
});

// ---------------------------------------------------------------- a stream gone silent

// A connection that died without closing: the element dry at its place, 'waiting' said, no error.
const dry = t => { t.media.state(t.el).readyState = 2; t.el.dispatchEvent(new t.w.Event('waiting')); };
const progress = t => t.el.dispatchEvent(new t.w.Event('progress'));
async function silentStream(answers, opts) {
    const t = await playing(answers, opts);
    dry(t);
    return t;
}
test('server-wait', async check => {
    for (const film of [false, true]) {
        const t = await silentStream([0, 'silence', 503, 200], { film }), url = t.el.src, kind = film ? 'a film' : 'a song';
        await wait(9000);
        const early = t.asked.length;
        await wait(7000);
        check('silent: ' + kind + ' is asked for after 15 s with nothing coming', !early && t.asked.length === 1 && t.asked[0].method === 'HEAD' && t.asked[0].url === url, early + ' ' + t.asked.length);
        await wait(20000);
        check('silent: ' + kind + ' plays on from its place once the server answers, nobody told of an error', t.reloads() === 1 && t.el.src === url && !t.el.paused && t.el.currentTime === 60 && !t.heard() && t.starts() === 1 && t.asked.length === 4, [t.reloads(), t.el.paused, t.el.currentTime, t.heard(), t.asked.length].join());
        check('silent: ' + kind + ': the note is said, once, and it is counted', t.notes.join('|') === NOTE && appliedCount(t.w, 'server-wait') === 1, t.notes.length + ' ' + appliedCount(t.w, 'server-wait'));
        t.media.advance(t.el, 30);
        await wait(60000);
        check('silent: ' + kind + ' is asked for no more after it', t.asked.length === 4 && t.reloads() === 1, t.asked.length);
    }
});
test('server-wait', async check => {
    // Not silent: a slow connection, one that goes on by itself, a sound output that stands still with all it needs.
    const slow = await silentStream([200]);
    for (let i = 0; i < 30; i++) { await wait(10000); progress(slow); }
    check('silent: a stream that comes slowly is left alone', !slow.asked.length && !slow.reloads(), slow.asked.length);
    const starts = await silentStream([200]);
    for (let i = 0; i < 12; i++) { await wait(9000); progress(starts); starts.media.state(starts.el).readyState = 4; starts.media.advance(starts.el, 2); await wait(1000); dry(starts); }
    check('silent: nor one that starts and stops', !starts.asked.length && !starts.reloads(), starts.asked.length);
    const full = await silentStream([200]);
    full.media.state(full.el).readyState = 4;
    await wait(60000);
    check('silent: nor one that stands still with enough to play', !full.asked.length, full.asked.length);
    const back = await silentStream([503]);
    await wait(20000);
    const asked = back.asked.length;
    progress(back);
    back.media.state(back.el).readyState = 4;
    back.media.advance(back.el, 1);
    await wait(60000);
    check('silent: one that goes on by itself while the server is asked is not loaded again', asked > 0 && back.asked.length <= asked + 1 && !back.reloads(), asked + ' ' + back.asked.length + ' ' + back.reloads());
    const later = back.asked.length;
    dry(back);
    await wait(16000);
    check('silent: and is asked for the next time it goes silent', back.asked.length === later + 1, later + ' ' + back.asked.length);
});
test('server-wait', async check => {
    // Data that comes just as the server answers: the stream plays, and isn't started again.
    const t = await silentStream(['silence', 200]);
    await wait(16000);
    progress(t);
    t.media.state(t.el).readyState = 4;
    t.media.advance(t.el, 1);
    await wait(30000);
    check('silent: fed before the server answers: not loaded again', t.asked.length === 1 && !t.reloads(), t.asked.length + ' ' + t.reloads());
});
test('server-wait', async check => {
    // Pause and Play.
    const t = await silentStream([200]);
    await wait(6000);
    t.pm.pause();
    await wait(60000);
    const quiet = !t.asked.length;
    t.el.play().catch(() => {}); // the element says 'waiting' again, dry as it is
    await wait(17000);
    check('silent: paused, it is left alone; played again, it comes back', quiet && t.reloads() === 1 && !t.el.paused && t.el.currentTime === 60, quiet + ' ' + t.reloads());
    const held = await silentStream([503, 503, 200]);
    await wait(16000);
    held.pm.pause();
    await wait(20000);
    check('silent: paused while the server is asked: loaded again, paused at its place', held.reloads() === 1 && held.el.paused && held.el.currentTime === 60, held.reloads() + ' ' + held.el.paused);
});
test('server-wait', async check => {
    // A seek meanwhile, on the same dead connection.
    for (const at of [3000, 17000]) {
        const t = await silentStream([503, 503, 200]);
        await wait(at);
        t.pm.seek(1200000000, t.audio);
        t.media.state(t.el).readyState = 2;
        await wait(60000);
        check('silent: a seek after ' + at + ' ms: it plays on from there', t.reloads() === 1 && t.el.currentTime === 120 && !t.el.paused, t.reloads() + ' ' + t.el.currentTime);
    }
});
test('server-wait', async check => {
    // Something comes while the server is asked, and then nothing more: asked for afresh.
    const t = await silentStream([() => { if (t.asked.length === 1) { progress(t); } return 200; }]);
    await wait(17000);
    const early = t.reloads();
    await wait(45000);
    check('silent: again, after a moment in which it wasn\'t: loaded again', !early && t.reloads() === 1, early + ' ' + t.reloads() + ' ' + t.asked.length);
});
test('server-wait', async check => {
    // It stutters just before the connection dies: a second played on, dry again as it is looked at.
    const t = await silentStream([200]);
    await wait(2000);
    progress(t);
    t.media.advance(t.el, 1);
    dry(t);
    await wait(30000);
    check('silent: after a stutter: loaded again', t.reloads() === 1 && t.el.currentTime === 61, t.reloads() + ' ' + t.el.currentTime);
    // The server found away, what the user does doesn't make the wait begin again.
    for (const [name, act] of [['a seek', x => { x.pm.seek(1200000000 + x.asked.length * 10000000, x.audio); x.media.state(x.el).readyState = 2; }], ['a few bytes', progress]]) {
        let status = 503;
        const x = await silentStream([() => status]);
        await wait(17000);
        for (let i = 0; i < 3; i++) { act(x); await wait(20000); }
        status = 200;
        await wait(3000);
        check('silent: ' + name + ' while the server is away: loaded again at once it is back', x.reloads() === 1, x.reloads() + ' ' + x.asked.length);
    }
    // With no places to go to, only slow for all that is known: let be for a minute, then Jellyfin's to start again.
    const slow = await silentStream([200]);
    slow.media.seekables = () => [];
    await wait(50000);
    const letBe = slow.asked.length > 0 && !slow.heard();
    await wait(20000);
    check('silent: with no places to go to, the server there: Jellyfin is told after a minute', letBe && slow.heard() === 'NETWORK_ERROR' && !slow.reloads(), letBe + ' ' + slow.heard() + ' ' + slow.reloads());
    const gone = await silentStream([404]);
    await wait(25000);
    check('silent: a file the server hasn\'t any more: Jellyfin is told', gone.heard() === 'NETWORK_ERROR', gone.heard());
    // Coming again by itself as the server is asked: not cut off, however dry yet.
    const comes = await silentStream(['silence', 200]);
    await wait(16000);
    for (let i = 0; i < 40; i++) { await wait(1000); progress(comes); }
    check('silent: one that comes again, slowly, is not started again', !comes.reloads() && comes.asked.length > 1, comes.reloads() + ' ' + comes.asked.length);
    // Paused and played again while the server is away: loaded again once.
    let there = false;
    const twice = await silentStream([() => (there ? 200 : 503)]);
    await wait(17000);
    twice.pm.pause();
    await wait(6000);
    twice.el.play().catch(() => {});
    dry(twice);
    await wait(40000);
    there = true;
    await wait(12000);
    check('silent: paused and played while it waits: loaded again once', twice.reloads() === 1, twice.reloads());
});
test('server-wait', async check => {
    // Loaded again, and silent again: a slow server gets longer each time, a dead connection is still seen.
    const t = await silentStream([200]), at = [];
    t.media.defaultDuration = undefined; // nothing comes of a load
    const from = Date.now();
    t.el.addEventListener('emptied', () => at.push(Math.round((Date.now() - from) / 5000) * 5));
    await wait(245000);
    // each may come a look (5 s) late, on a busy machine
    check('silent: loaded again after 15 s, then 30, 60 and 120 more', at.length === 4 && [15, 30, 60, 120].every((s, i) => { const gap = at[i] - (at[i - 1] || 0); return gap === s || gap === s + 5; }), at.join());
    t.media.metadata(t.el, 180);
    progress(t);
    await wait(100);
    t.media.advance(t.el, 5);
    await wait(10000);
    dry(t);
    await wait(17000);
    check('silent: once it has played on, after 15 s again', at.length === 5 && t.el.currentTime === 65, at.join() + ' ' + t.el.currentTime);
});
test('server-wait', async check => {
    // Handed to Jellyfin, whose retry takes its time: not handed again meanwhile.
    const told = await silentStream([503, 200], { film: true });
    told.media.seekables = () => [];
    await wait(19000);
    const once = told.pm.errors.length;
    await wait(20000);
    check('silent: handed to Jellyfin once, however long its retry takes', once === 1 && told.pm.errors.length === 1, once + ' ' + told.pm.errors.length);
    // One refusal in passing (a disk waking up): asked once more before Jellyfin hears of it.
    for (const status of [500, 404]) {
        const t = await silentStream([status, 200]);
        await wait(25000);
        check('silent: one ' + status + ' in passing: loaded again, Jellyfin hearing nothing', t.reloads() === 1 && !t.heard(), t.reloads() + ' ' + t.heard());
    }
    // It comes again in bursts, ten seconds apart, before the server has answered.
    const bursts = await silentStream(['silence', 200]);
    await wait(17000);
    for (let i = 0; i < 12; i++) { progress(bursts); await wait(10000); }
    check('silent: one that comes again in bursts is not started again', !bursts.reloads() && bursts.asked.length > 1, bursts.reloads() + ' ' + bursts.asked.length);
});
test('server-wait', async check => {
    // The error comes at last, while the server is asked: its connection is what died.
    const t = await silentStream([503, 200]);
    await wait(16000);
    t.media.fail(t.el, 2);
    await wait(10000);
    check('silent: given up by the browser meanwhile: loaded again, once, Jellyfin hearing nothing', t.reloads() === 1 && !t.heard() && t.el.currentTime === 60 && !t.el.paused, t.reloads() + ' ' + t.heard());
});
test('server-wait', async check => {
    // What the server refuses, or can't be taken up at a place, is Jellyfin's, once the server is there.
    for (const [name, after, answers, before] of [
        ['gone', 16000, [503, 404], () => {}],
        ['with no places to go to', 16000, [503, 200], t => t.media.setSeekable(t.el, [])]
    ]) {
        const t = await playing(answers);
        before(t);
        dry(t);
        await wait(after);
        const early = t.pm.errors.length;
        await wait(5000);
        check('silent: a stream ' + name + ': Jellyfin is told, once the server is back', !early && t.pm.errors.length === 1 && t.pm.errors[0].type === 'NETWORK_ERROR', JSON.stringify(t.pm.errors));
    }
    const paused = await silentStream([503, 404]);
    await wait(16000);
    paused.pm.pause();
    await wait(10000);
    const quiet = !paused.pm.errors.length;
    paused.el.play().catch(() => {});
    await wait(1000);
    check('silent: the same, paused meanwhile: at the user\'s Play', quiet && paused.pm.errors.length === 1 && !paused.w.__webClientFixes.failed.length, quiet + ' ' + paused.pm.errors.length + ' ' + paused.w.__webClientFixes.failed);
});
test('server-wait', async check => {
    for (const [name, opts, before] of [
        ['HLS the browser plays itself', { film: true, src: 'http://srv/videos/f1/master.m3u8?api_key=k' }],
        ['another address', { src: 'http://elsewhere/a.mp3' }],
        ['a stream still loading', {}, t => { t.audio.streamInfo.started = false; }],
        ['another plugin\'s player', { players: p => [p.another('otherplayer')] }],
        ['a SyncPlay group', {}, t => { t.pm.syncPlayEnabled = true; }],
        ['the fix off', { fixes: ['wake-audio'] }]
    ]) {
        const t = await playing([200], opts);
        if (before) { before(t); }
        dry(t);
        await wait(60000);
        check('silent: ' + name + ' is left alone', !t.asked.length && !t.reloads() && !t.heard(), t.asked.length + ' ' + t.reloads());
    }
    for (const [name, meanwhile] of [['Stop', t => t.pm.stop()], ['Next', t => t.pm.nextTrack()], ['a stream change on its way', t => { t.audio.isChangingStream = true; }]]) {
        for (const at of [6000, 16000]) {
            const t = await silentStream([503]);
            await wait(at);
            const asked = t.asked.length;
            meanwhile(t);
            await wait(60000);
            check('silent: ' + name + ' after ' + at + ' ms ends it', t.asked.length <= asked + 1 && !appliedCount(t.w, 'server-wait') && !t.heard(), asked + ' ' + t.asked.length);
        }
    }
});
test('server-wait', async check => {
    // A phone's hidden page: its timers may run once a minute.
    const t = await playing([200]), later = t.w.setTimeout.bind(t.w);
    t.w.setTimeout = (fn, ms, ...a) => later(fn, ms >= 1000 ? Math.max(ms, 60000) : ms, ...a);
    dry(t);
    await wait(130000);
    check('silent: on a hidden page, seen at the second look', t.reloads() === 1, t.reloads() + ' ' + t.asked.length);
});
// A segment on its way through hls.js, which has given it size bytes so far.
async function segmentComing(opts = {}) {
    const s = await segmentAsked(() => 200, opts);
    clearTimeout(s.loader.request);
    s.loader.callbacks.onTimeout = () => s.heard.push('timeout');
    return s;
}
test('server-wait', async check => {
    const s = await segmentComing();
    await wait(60000);
    const early = s.heard.length; // its first byte is hls.js's to wait for
    for (let i = 1; i <= 6; i++) { s.loader.stats.loaded = i * 1000; await wait(10000); }
    check('silent hls: a segment that hasn\'t begun, or comes slowly, is left alone', !early && !s.heard.length, early + ' ' + s.heard.join());
    await wait(12000);
    check('silent hls: one that stops coming times out, for hls.js to ask again', s.heard.join() === 'timeout', s.heard.join());
    for (const [name, change, opts] of [
        ['one that has come', x => { x.loader.stats.loading.end = 5; }], ['one given up', x => x.loader.destroy()],
        ['another server\'s', () => {}, { url: 'http://elsewhere/hls/1.ts' }],
        ['one of an hls.js that isn\'t the player\'s', x => { x.t.video._hlsPlayer = null; }],
        ['the first playlist', () => {}, { playlist: 'manifest' }], ['a playlist, which has a limit of its own', () => {}, { playlist: 'level' }]
    ]) {
        const x = await segmentComing(opts);
        x.loader.stats.loaded = 1000;
        await wait(6000);
        change(x);
        await wait(60000);
        check('silent hls: ' + name + ' is left alone', !x.heard.length && !x.w.__webClientFixes.failed.length, x.heard.join() + ' ' + x.w.__webClientFixes.failed);
    }
});

// ---------------------------------------------------------------- what the server refuses for good

// A film converted on the fly (or opts.live, a channel) at 1:00, whose stream the server refuses for good, as jellyfin-web
// has it then: hls.js ended, its element empty, and nobody told (bindEventsToHlsPlayer, 275-292). opts.between(t): what
// happens meanwhile.
async function refused(opts = {}, status = 404) {
    const t = await jellyfinPlayback(opts.fixes || ['server-wait'], {
        hls: true,
        before: win => { win.Dashboard = { alert() {} }; }
    });
    const hls = hlsWith(() => status);
    t.w.Hls = hls.Hls;
    t.pm.play({ items: [transcoded('film1')] });
    await t.started(0);
    const el = t.lastElement(), player = t.video, config = Object.assign({}, hls.Hls.DefaultConfig);
    t.media.advance(el, 60);
    const refuse = () => {
        const mine = player._hlsPlayer;
        mine.config = config;
        const loader = new (config.fLoader || config.loader)(config);
        loader.load({ url: SEGMENT }, { loadPolicy: { errorRetry: null } }, { onSuccess() {}, onError: () => mine.destroy() });
    };
    if (opts.live) { Object.assign(player.streamInfo, { liveStreamId: 'live1', url: player.streamInfo.url + '&LiveStreamId=live1&AllowVideoStreamCopy=false&TranscodeReasons=ContainerNotSupported' }); }
    const stream = player.streamInfo;
    if (opts.paused) { t.pm.pause(player); }
    refuse();
    await wait(2002); // asked for twice, two seconds apart
    if (opts.between) { opts.between(t, stream); }
    await wait(1000);
    return Object.assign(t, { el, player, stream, refuse });
}
test('server-wait', async check => {
    const t = await refused();
    check('refused: Jellyfin is told, once, and tries again from the place', t.pm.errors.length === 1 && t.pm.errors[0].type === 'SERVER_ERROR' && t.pm.errors[0].retried && t.pm.errors[0].ticks === 600000000, JSON.stringify(t.pm.errors));
    check('refused: the film goes on in its new stream', t.pm.changes.length === 1 && t.player.streamInfo !== t.stream && appliedCount(t.w, 'server-wait') === 1, t.pm.changes.length + ' ' + appliedCount(t.w, 'server-wait'));
});
test('server-wait', async check => {
    // Paused at 1:00 as its stream is refused, and taken to 1:30 before it is played again: from 1:30, not 2:30.
    const t = await refused({ paused: true });
    t.pm.seek(900000000, t.player);
    t.pm.unpause(t.player);
    await wait(1000);
    check('refused while paused, then a seek to 1:30: Jellyfin tries again from there', t.pm.errors.length === 1 && t.pm.errors[0].ticks === 900000000, JSON.stringify(t.pm.errors));
});
test('server-wait', async check => {
    // Paused at 1:00 as its stream is refused, and another film picked, which plays in the same element: from its start.
    // (A browser's element keeps a time it is given through the next load; the fake's doesn't.)
    const t = await refused({ paused: true }), held = t.el.currentTime, before = t.pm.streamInfos.length;
    let time = held;
    Object.defineProperty(t.el, 'currentTime', { configurable: true, get: () => time, set: v => { time = v; } });
    t.pm.play({ items: [transcoded('film2')] });
    await until(() => t.pm.streamInfos.length > before, 30000);
    await wait(10);
    check('refused while paused, then another film picked: that one doesn\'t start at the first one\'s place', held === 60 && time === 0, `${held} ${time}`);
});
test('server-wait', async check => {
    // With early-pause, which keeps a pause through Jellyfin's retry: the emptied element reads paused, and Jellyfin
    // reads its state as it is told (its timeupdate, a progress report), by then with the film's place, this fix's.
    let read = null;
    const t = await refused({ fixes: ['server-wait', 'early-pause'], between: t => t.w.Events.on(t.video, 'error', () => { read = t.pm.getPlayerState(t.video).PlayState; }) });
    check('refused, with early-pause: a film that played goes on playing', read.IsPaused && read.PositionTicks === 600000000 && t.pm.changes.length === 1 && !t.video.paused() && !appliedCount(t.w, 'early-pause'), `${JSON.stringify(read)} ${t.pm.changes.length} ${t.video.paused()} ${appliedCount(t.w, 'early-pause')}`);
});
test('server-wait', async check => {
    for (const [name, between, errors] of [
        // jellyfin-web's PR 8958 tells playbackManager of it itself
        ['told by jellyfin-web already', t => t.w.Events.trigger(t.video, 'error', [{ type: 'SERVER_ERROR' }]), 1],
        ['stopped meanwhile', t => t.pm.stop(), 0],
        ['a change of stream under way', t => { t.video.isChangingStream = true; }, 0],
        ['hls.js still playing', (t, stream) => { t.video._hlsPlayer.media = t.lastElement(); }, 0]
    ]) {
        const t = await refused({ between });
        check('refused, ' + name + ': nothing more is told', t.pm.errors.length === errors, JSON.stringify(t.pm.errors));
    }
});
test('server-wait', async check => {
    // Paused, it stays so until the user plays: Jellyfin's retry plays by itself.
    for (const live of [false, true]) {
        const t = await refused({ live, paused: true });
        await wait(10000);
        const quiet = !t.pm.errors.length && !t.pm.changes.length;
        t.pm.unpause(t.player);
        await wait(1000);
        check('refused while paused, ' + (live ? 'a channel' : 'a film') + ': nothing plays until the user does', quiet && t.pm.errors.length === 1 && t.pm.changes.length === 1, quiet + ' ' + JSON.stringify(t.pm.errors));
        const gone = await refused({ live, paused: true });
        gone.pm.stop();
        await wait(100);
        gone.el.dispatchEvent(new gone.w.Event('play'));
        await wait(500);
        check('refused while paused, then stopped: nothing is told', !gone.pm.errors.length, JSON.stringify(gone.pm.errors));
    }
});
test('server-wait', async check => {
    // After a restart the server has no stream for the channel's LiveStreamId: the retry has to open it anew.
    const t = await refused({ live: true, between: (s, stream) => { stream.mediaSource.LiveStreamId = 'live1'; } });
    check('live: the retry asks for no old stream, and may take the picture as it is', t.stream.liveStreamId === null && !/TranscodeReasons|StreamCopy/.test(t.stream.url) && t.pm.errors.length === 1 && t.pm.errors[0].retried, t.stream.url + ' ' + JSON.stringify(t.pm.errors));
    check('live: a stop\'s report still names the stream (2221), for the server to close the channel opened under its id', t.stream.mediaSource.LiveStreamId === 'live1', t.stream.mediaSource.LiveStreamId);
    // An M3U channel gets the same id again, with its tuner to close, for something stopped before it starts (closeLive).
    const m3u = await refused({ live: true, fixes: ['server-wait', 'skipped-load'], between: s => s.pm.getPlayerState(s.player) });
    await until(() => m3u.player.streamInfo !== m3u.stream);
    m3u.player.streamInfo = m3u.stream;
    m3u.player.streamInfo = Object.assign({}, m3u.pm.streamInfos[m3u.pm.streamInfos.length - 1], { liveStreamId: 'live1', started: false });
    const stopped = m3u.pm.getPlayerState(m3u.player).PlayState.LiveStreamId;
    check('live: opened anew under its old id, and stopped before it starts: the fix\'s to close', stopped === null, stopped);
    // It fails again at once: the second time the channel is Jellyfin's to give up.
    await until(() => t.player.streamInfo !== t.stream && t.player._hlsPlayer && !t.player._hlsPlayer.destroyed);
    Object.assign(t.player.streamInfo, { liveStreamId: 'live2' });
    const second = t.player.streamInfo;
    t.refuse();
    await wait(4000);
    check('live: opened anew once a minute at most', second.liveStreamId === 'live2' && t.pm.errors.length === 2, second.liveStreamId + ' ' + t.pm.errors.length);
});

test('server-wait', async check => {
    // A conversion that failed: the server still has the channel's stream, and its tuner.
    const t = await refused({ live: true }, 500);
    check('live: refused for another reason, its stream is kept for the retry', t.stream.liveStreamId === 'live1' && t.pm.errors.length === 1, t.stream.liveStreamId + ' ' + t.pm.errors.length);
});

// ---------------------------------------------------------------- the next item

const showItem = id => Object.assign(filmItem(id), { Type: 'Episode' });
const LIMIT = 300000;
// jellyfin-web 12.4's playbackManager with items playing, the first one started. Each play asks the server for its item
// first (getItem, playbackmanager.js 2681), through fetch, the answer being server.status (fetched), or server.fetch()'s: the fake doesn't
// ask, so a player's getDeviceProfile, which the play waits for as well, does; and after it for the album of an item with
// one (3036), as for a song's stream's kind (HEAD) with opts.hls. play({ ids }) asks for the items ('items'). server.only:
// a list of what the server is away for, the rest answered. asked: the ids asked for since the first
// item; starts: the items started; notes, spinner (shown or not); said(): Jellyfin's error messages.
async function queue(items, opts = {}) {
    const server = { status: 200 }, asked = [], caches = [], signals = [], starts = [], notes = [], spinner = { on: false, show() { this.on = true; }, hide() { this.on = false; } };
    const t = await jellyfinPlayback(opts.fixes || ['server-wait'], {
        players: opts.players, app: opts.app, hls: opts.hls,
        head: url => t.w.fetch(url, { method: 'HEAD' }).then(r => (r.status < 400 ? 'audio/mpeg' : Promise.reject(r))),
        pm: Object.assign({ loading: spinner, library: { picked: songItem('picked'), other: songItem('other') } }, opts.pm),
        made: pm => {
            const play = pm.play;
            pm.play = function (o) {
                if (!o.ids || o.ids[0] === 'photo1') { return play.call(pm, o); }
                if (opts.reports) { t.w.fetch('http://srv/WebClientFixes/AppliedAll', { method: 'POST' }).catch(() => {}); } // another fix's, in the same turn
                if (opts.other) { t.w.fetch('http://srv/Another/State').catch(() => {}); }
                const lists = [];
                for (let i = 0; i < o.ids.length; i += 40) { lists.push(o.ids.slice(i, i + 40)); } // as getItems.ts splits them
                const played = Promise.all(lists.map(ids => t.w.fetch('http://srv/Users/u1/Items?Ids=' + ids).then(r => (r.status < 400 ? r : Promise.reject(r)))))
                    .then(() => play.call(pm, Object.assign({}, o, { ids: o.ids.slice(0, 1) })));
                return opts.mute ? void played.catch(() => {}) : played;
            };
        },
        before: win => {
            win.Loading = spinner;
            win.ApiClient = { getUrl: path => 'http://srv/' + path };
            win.Dashboard = { alert: text => notes.push(text), showLoadingMsg: () => spinner.show(), hideLoadingMsg: () => spinner.hide() };
            win.fetch = (url, init = {}) => {
                const what = init.method === 'HEAD' ? 'stream' : /Items\?/.test(url) ? 'items' : /([^/?]+)$/.exec(url)[1];
                if (what !== 'Enabled') { asked.push(what); caches.push(init.cache || ''); signals.push(init.signal); }
                if (what === 'State') { return new Promise(() => {}); }
                const status = server.only && what !== 'Enabled' && !server.only.includes(what) ? 200 : server.status;
                if (server.fetch || status === 'silence') {
                    return new Promise((yes, no) => { // given up as asked, as a real one
                        if (init.signal) { init.signal.addEventListener('abort', () => no(new win.TypeError('aborted'))); }
                        if (server.fetch) { server.fetch(what, init, url).then(yes, no); }
                    });
                }
                return fetched(status).catch(() => { throw new win.TypeError('Failed to fetch'); });
            };
        }
    });
    t.pm.getPlayers().forEach(player => {
        const profile = player.getDeviceProfile;
        const ask = id => t.w.fetch('http://srv/Users/u1/Items/' + id).then(r => (r.status < 400 ? r : Promise.reject(r)));
        player.getDeviceProfile = function (item, options) {
            return options ? profile.apply(this, arguments) : ask(item.Id).then(() => opts.between && wait(opts.between)).then(() => item.AlbumId && ask(item.AlbumId)).then(() => profile.apply(this, arguments));
        };
    });
    t.w.Events.on(t.pm, 'playbackstart', (e, player, state) => starts.push(state.NowPlayingItem.Id));
    t.pm.play({ items });
    await until(() => starts.length);
    await wait(10);
    asked.length = caches.length = signals.length = 0;
    return Object.assign(t, {
        server, asked, caches, signals, starts, notes, spinner,
        said: () => t.pm.messages.join(),
        next: () => t.pm.nextTrack(t.pm.getCurrentPlayer()),
        previous: () => t.pm.previousTrack(t.pm.getCurrentPlayer()),
        tap: i => t.pm.setCurrentPlaylistItem(t.pm._playQueueManager.getPlaylist()[i].PlaylistItemId, t.pm.getCurrentPlayer()),
        stop: () => t.pm.stop(t.pm.getCurrentPlayer()),
        closePage: () => {
            const page = t.w.document.body.appendChild(t.w.document.createElement('div'));
            page.id = 'videoOsdPage';
            viewEvent(page, 'viewbeforehide');
        },
        back: async ms => { server.status = 200; await wait(ms == null ? 2500 : ms); }, // the server is back
        detail: () => ['starts ' + starts, 'asked ' + asked, 'said ' + t.pm.messages, 'notes ' + notes.length, 'spinner ' + spinner.on, 'applied ' + appliedCount(t.w, 'server-wait'), 'failed ' + t.w.__webClientFixes.failed].join('; ')
    });
}
const songs = () => ['song1', 'song2', 'song3'].map(songItem), shows = () => ['show1', 'show2', 'show3'].map(showItem);
const five = () => queue(['song1', 'song2', 'song3', 'song4', 'song5'].map(songItem), { fixes: ['server-wait', 'next-twice'] });
// The same, its server away, and Next pressed: waiting for ms.
async function waiting(items, opts = {}, ms = 5000) {
    const t = await queue(items, opts);
    Object.assign(t.server, { status: opts.status == null ? 0 : opts.status, only: opts.only });
    t.next();
    await wait(ms);
    return t;
}
test('server-wait', async check => {
    for (const [kind, items, second] of [['song', songs(), 'song2'], ['episode', shows(), 'show2']]) {
        const t = await queue(items);
        t.server.status = 0;
        t.media.finish(t.lastElement());
        await wait(5000);
        const waited = t.starts.length === 1 && !t.said() && t.asked.length === 3 && t.asked.every(id => id === second);
        check('next ' + kind + ': at the end of one, the next waits, asked for every two seconds', waited, t.detail());
        check('next ' + kind + ': a note says so, once', t.notes.join('|') === NOTE, t.detail());
        t.server.status = 503;
        await wait(20000);
        await t.back();
        check('next ' + kind + ': it plays once the server is back', t.starts.join() === items[0].Id + ',' + second && !t.said() && t.notes.length === 1 && appliedCount(t.w, 'server-wait') === 1, t.detail());
        const asked = t.asked.length;
        await wait(10000);
        check('next ' + kind + ': and is asked for no more', t.asked.length === asked, t.detail());
        t.next();
        await wait(100);
        check('next ' + kind + ': the queue goes on after it', t.starts.length === 3 && !t.said(), t.detail());
    }
});
test('server-wait', async check => {
    // A break of a moment: no note.
    const t = await waiting(songs(), {}, 1000);
    await t.back();
    check('next: a break of a moment is waited out without a word', t.starts.join() === 'song1,song2' && !t.notes.length && !t.said(), t.detail());
});
test('server-wait', async check => {
    // The phone's signal is back: no two seconds' wait.
    const t = await waiting(songs()), asked = t.asked.length;
    t.server.status = 200;
    t.w.dispatchEvent(new t.w.Event('online'));
    await wait(50);
    check('next: asked for at once when the browser is back online', t.starts.join() === 'song1,song2' && t.asked.length === asked + 1, t.detail());
    t.w.dispatchEvent(new t.w.Event('online'));
    await wait(5000);
    check('next: not again after it', t.asked.length === asked + 1, t.detail());
});
test('server-wait', async check => {
    // The spinner: jellyfin-web shows it for a song too, over every page.
    const song = await waiting(songs()), show = await waiting(shows());
    check('next: no spinner over the pages while a song waits; an episode keeps its own', !song.spinner.on && show.spinner.on, song.detail() + ' / ' + show.detail());
});
test('server-wait', async check => {
    // Pressed again, and gone back, while it waits.
    const next = await waiting(songs()), asked = next.asked.length;
    next.next();
    await wait(50);
    check('next: pressed again while it waits: asked for at once, the same one', next.asked.length === asked + 1 && next.asked[asked] === 'song2', next.detail());
    await next.back();
    check('next: pressed again while it waits: that one plays', next.starts.join() === 'song1,song2' && !next.said(), next.detail());

    for (const [name, items, move] of [
        ['Previous', songs(), t => t.previous()],
        ['Previous, an episode', shows(), t => t.previous()],
        ['another entry of the queue', songs(), t => t.tap(0)]
    ]) {
        const t = await queue(items);
        t.next();
        await wait(100); // the second plays
        t.server.status = 0;
        t.next();
        await wait(5000);
        move(t);
        await wait(5000);
        const still = !t.said() && t.starts.length === 2;
        await t.back();
        check('next: ' + name + ' while it waits: that one waits in its place, and plays', still && t.starts[2] === items[0].Id && t.starts.length === 3 && !t.said(), t.detail());
    }
});
test('server-wait', async check => {
    // Something else picked while it waits: before the server is back (Jellyfin's to refuse), and once it is.
    for (const [name, items, pick] of [['a song, over a song', songs(), songItem('picked')], ['a film, over a song', songs(), filmItem('picked')], ['a song, over an episode', shows(), songItem('picked')], ['an episode, over an episode', shows(), showItem('picked')]]) {
        const t = await waiting(items);
        t.server.status = 200;
        t.pm.play({ items: [pick] });
        await wait(10000);
        check('next: ' + name + ' picked while it waits plays, and the next one never does', t.starts.join() === items[0].Id + ',picked' && !t.said() && t.pm.getCurrentPlayer() === (pick.MediaType === 'Audio' ? t.audio : t.video), t.detail());
    }
    const away = await waiting(songs());
    away.pm.play({ items: [songItem('picked')] });
    await wait(100);
    check('next: picked with the server still away: Jellyfin says so', away.said() === 'ErrorDefault', away.detail());
    await away.back(10000);
    check('next: and the one that waited doesn\'t play after it', away.starts.length === 1, away.detail());
});
test('server-wait', async check => {
    // What plays beside a song leaves the wait alone: a photo, a theme song.
    for (const [name, options] of [['a photo', { items: [{ Id: 'photo1', Type: 'Photo', MediaType: 'Photo', ServerId: 'srv1' }] }], ['a book', { items: [{ Id: 'book1', Type: 'Book', MediaType: 'Book', ServerId: 'srv1' }] }], ['a photo\'s card', { ids: ['photo1'], serverId: 'srv1' }]]) {
        const t = await waiting(songs());
        Promise.resolve(t.pm.play(options)).catch(() => {}); // the fake has no player for it
        await wait(100);
        await t.back();
        check('next: ' + name + ' opened while a song waits: the song still plays', t.starts.includes('song2'), t.detail());
    }
    const theme = await waiting(songs());
    theme.server.status = 200;
    let answered = ''; // jellyfin-web has the page's own once it is played, and hears no refusal (themeMediaPlayer.js 48)
    Promise.resolve(theme.pm.play(Object.assign({ items: [songItem('theme')] }, THEME_PLAY))).then(() => { answered = 'played'; }, () => { answered = 'refused'; });
    await wait(3000);
    check('next: a theme song on a page opened as the server is back: not played, its play never answered; the queue goes on', !answered && theme.starts.join() === 'song1,song2' && !theme.said(), theme.detail());
});
test('server-wait', async check => {
    // A Stop, with and without the player named.
    for (const [name, items, fixes] of [['a song', songs()], ['an episode', shows()], ['a song, with next-stop', songs(), ['server-wait', 'next-stop']], ['an episode, with next-stop', shows(), ['server-wait', 'next-stop']]]) {
        const t = await waiting(items, { fixes }), asked = t.asked.length;
        t.stop();
        await wait(100);
        const quiet = !t.said() && !t.spinner.on;
        await t.back(20000);
        check('next: a Stop while ' + name + ' waits ends it for good, with no message', quiet && t.starts.length === 1 && t.asked.length === asked && !t.said(), t.detail());
    }
    // A Stop before the request, which next-stop keeps from being sent.
    const t = await queue(songs(), { fixes: ['server-wait', 'next-stop'] });
    t.server.status = 0;
    t.next();
    t.stop();
    await wait(10000);
    check('next: a Stop before the server failed to answer: no message, nothing plays', !t.said() && t.starts.length === 1 && t.asked.length <= 1, t.detail());
});
test('server-wait', async check => {
    // The video page closed while an episode waits; a song's wait has no page.
    for (const [name, items, plays] of [['an episode', shows(), false], ['a song', songs(), true]]) {
        const t = await waiting(items);
        t.closePage();
        await wait(10);
        await t.back(10000);
        check('next: the video page closed while ' + name + ' waits: ' + (plays ? 'it still plays' : 'the wait ends'), (t.starts.length === 2) === plays && !t.said(), t.detail());
    }
});
test('server-wait', async check => {
    // Five minutes, and no more.
    const t = await waiting(songs(), {}, LIMIT - 5000), before = !t.said() && t.starts.length === 1;
    await wait(8000);
    const asked = t.asked.length;
    check('next: given up after five minutes, with Jellyfin\'s message', before && t.said() === 'ErrorDefault' && t.notes.length === 1, t.detail());
    await t.back(10000);
    check('next: and not asked for after that', t.starts.length === 1 && t.asked.length === asked, t.detail());
    // A phone asleep: its timers stood still, its clock didn't.
    const slept = await waiting(songs());
    shiftClock(slept.w, () => 3 * 3600000);
    await slept.back(3000);
    check('next: after hours asleep nothing starts playing', slept.starts.length === 1 && slept.said() === 'ErrorDefault', slept.detail());
});
test('server-wait', async check => {
    // A phone's signal gone: a request can hang for minutes on the dead connection.
    const t = await waiting(songs(), { status: 'silence' }, 9000), early = t.asked.length === 1 && !t.notes.length;
    await wait(14000);
    check('next: a request without an answer: said once a ping has none either, and asked again', early && t.asked.length === 2 && t.notes.length === 1 && !t.said(), t.detail());
    await t.back(12500);
    check('next: it plays once the server is back', t.starts.join() === 'song1,song2' && !t.said(), t.detail());
    // A slow server's answer still counts, however late.
    const slow = await queue(songs()), answers = [];
    slow.server.fetch = () => new Promise(resolve => answers.push(() => resolve({ status: 200, ok: true })));
    slow.next();
    await wait(26000);
    answers[0]();
    await wait(100);
    check('next: an answer that comes after the next asking still plays it', slow.asked.length === 2 && slow.starts.join() === 'song1,song2', slow.detail());
    await wait(30000);
    check('next: and nothing is asked for after it', slow.asked.length === 2 && slow.starts.length === 2, slow.detail());
});
test('server-wait', async check => {
    // What isn't the server's being away is Jellyfin's, at once.
    for (const status of [401, 403, 404, 500]) {
        const t = await waiting(songs(), { status }, 100);
        check('next: refused with ' + status + ': Jellyfin says so at once', t.said() === 'ErrorDefault' && t.asked.length === 1, t.detail());
    }
    // Gone by the time the server is back.
    const gone = await waiting(songs());
    gone.server.status = 404;
    await wait(3000);
    check('next: refused once the server is back: Jellyfin says so', gone.said() === 'ErrorDefault' && gone.starts.length === 1, gone.detail());
});
test('server-wait', async check => {
    // Left to Jellyfin: a first play, another plugin's player, a SyncPlay group.
    const first = await queue(songs());
    first.server.status = 0;
    first.pm.play({ items: [songItem('other')] });
    await wait(100);
    check('left alone: a play', first.said() === 'ErrorDefault' && first.asked.length === 1, first.detail());
    const theirs = await waiting(songs(), { players: p => [p.another('otherplayer'), p.video] }, 100);
    check('left alone: another plugin\'s player', theirs.said() === 'ErrorDefault' && theirs.asked.length === 1, theirs.detail());
    const group = await queue(songs());
    group.pm.syncPlayEnabled = true;
    group.server.status = 0;
    group.next();
    await wait(100);
    check('left alone: a SyncPlay group', group.said() === 'ErrorDefault' && group.asked.length === 1, group.detail());
});
// ---------------------------------------------------------------- the next item: presses at rarer moments

const EVERY = [['the fix alone', ['server-wait']], ['every fix', SCRIPT_FIXES]];
const pick = (t, item) => t.pm.play({ items: [item] });
// A queue whose next item's request hangs for ms, Next pressed. fail(): that request fails; the server is away, or
// answers again, from then on (server.status).
async function hanging(items, opts, ms) {
    const t = await queue(items, opts), fails = [];
    t.server.fetch = () => new Promise((resolve, reject) => fails.push(() => reject(new TypeError('Failed to fetch'))));
    t.next();
    await wait(ms);
    return Object.assign(t, { fail: () => { t.server.fetch = null; fails.forEach(f => f()); } });
}
test('server-wait', async check => {
    for (const [name, fixes] of EVERY) {
        const t = await hanging(songs(), { fixes }, 5000);
        t.server.status = 0;
        pick(t, songItem('early'));
        await wait(100);
        t.fail();
        await wait(5000);
        t.server.status = 200;
        await wait(1000);
        pick(t, songItem('picked'));
        await wait(3000);
        check('hanging, ' + name + ': something picked meanwhile, and lost: what is picked next plays', t.starts[t.starts.length - 1] === 'picked' && t.starts.length <= 3 && !t.starts.includes('song2'), t.detail());
    }
});
test('server-wait', async check => {
    for (const [name, fixes] of [EVERY[0], ['every fix but next-stop', SCRIPT_FIXES.filter(id => id !== 'next-stop')], EVERY[1]]) {
        const t = await waiting(songs(), { fixes });
        t.stop();
        await wait(1000);
        const empty = !t.pm._currentPlayer && !t.pm._playQueueManager.getPlaylist().length;
        t.server.status = 200;
        pick(t, songItem('picked'));
        await wait(3000);
        check('stopped, ' + name + ': the player is let go, the queue empty, and something picked plays', empty && t.starts.join() === 'song1,picked', empty + ' ' + t.detail());
    }
});
test('server-wait', async check => {
    // Next pressed while the item before still loads its file: that load answers late, after the stop.
    for (const [name, meanwhile, starts] of [
        ['a pick', t => { t.server.status = 200; pick(t, songItem('picked')); }, /picked$/],
        ['a Stop', t => t.stop(), /^show1(,show2)?$/]
    ]) {
        const t = await queue(shows(), { fixes: SCRIPT_FIXES });
        t.media.defaultDuration = undefined; // the next file loads until told otherwise
        t.next();
        await wait(1000);
        t.media.defaultDuration = 180;
        t.server.fetch = () => new Promise((resolve, reject) => { setTimeout(() => reject(new TypeError('Failed to fetch')), 1000); });
        t.next();
        await wait(5000);
        t.server.fetch = null;
        t.server.status = 0;
        meanwhile(t);
        await wait(500);
        t.server.status = 200;
        const asked = t.asked.length;
        await wait(10000);
        check('a load\'s late start doesn\'t free the wait: ' + name + ' ends it', starts.test(t.starts.join()) && !t.starts.includes('show3') && t.asked.length === asked, t.detail());
    }
});
test('server-wait', async check => {
    // Next, when what waits isn't the queue's next.
    for (const [name, move, expected] of [
        ['Previous', t => t.previous(), 'song1,song2'], // after the one that waits (next-twice)
        ['an entry picked', t => t.tap(0), 'song1,song2'],
        ['Repeat One\'s repeat', t => { t.pm.setRepeatMode('RepeatOne'); t.media.finish(t.lastElement()); }, 'song3']
    ]) {
        const t = await queue(songs(), { fixes: SCRIPT_FIXES });
        t.next();
        await wait(100);
        t.server.status = 0;
        move(t);
        await wait(5000);
        t.next();
        await wait(5000);
        await t.back();
        check('Next while ' + name + ' waits: ' + expected, t.starts.join() === 'song1,song2,' + expected && !t.said(), t.detail());
    }
});
test('server-wait', async check => {
    // Left while the request hangs, before the wait has begun.
    for (const [name, fixes] of EVERY) {
        const t = await hanging(shows(), { fixes }, 5000);
        t.closePage();
        await wait(6000);
        t.server.fetch = null;
        await t.back(20000);
        check('hanging, ' + name + ': the video page closed meanwhile: nothing plays on another page', t.starts.length === 1 && !t.said() && !t.pm._currentPlayer, t.detail());
    }
});
test('server-wait', async check => {
    // A phone asleep before the request failed.
    const t = await hanging(songs(), {}, 5000);
    shiftClock(t.w, () => 3 * 3600000);
    t.server.status = 200;
    t.fail();
    await wait(10000);
    check('hanging: failing after hours asleep, it is not asked for again', t.said() === 'ErrorDefault' && t.starts.length === 1 && t.asked.length === 1, t.detail());
});
test('server-wait', async check => {
    // The queue changed while its next song waits.
    const entry = (t, i) => t.pm._playQueueManager.getPlaylist()[i].PlaylistItemId;
    for (const [name, change, expected] of [
        ['the song that waits removed', t => t.pm.removeFromPlaylist([entry(t, 1)]), 'song1,song3'],
        ['another put before it (Play next)', t => t.pm.queueNext({ items: [songItem('sooner')] }), 'song1,song2'],
        ['the song that waits moved to the end', t => t.pm.movePlaylistItem(entry(t, 1), 2), 'song1,song2'],
        ['the queue turned round', t => { t.pm.movePlaylistItem(entry(t, 0), 2); t.pm.movePlaylistItem(entry(t, 0), 1); }, 'song1,song2'],
        ['Repeat One turned on, and another put before it', t => { t.pm.setRepeatMode('RepeatOne'); t.pm.queueNext({ items: [songItem('sooner')] }); }, 'song1,song2'],
        ['one added at its end', t => t.pm.queue({ items: [songItem('later')] }), 'song1,song2'],
        ['every song after this one removed', t => t.pm.removeFromPlaylist([entry(t, 1), entry(t, 2)]), 'song1']
    ]) {
        const t = await waiting(songs(), { fixes: SCRIPT_FIXES });
        change(t);
        await wait(2000);
        await t.back(5000);
        check('queue: ' + name + ': ' + (expected === 'song1,song2' ? 'what waits still plays' : 'the next one, if any, plays'), t.starts.join() === expected && !t.said(), t.detail());
    }
    // While a Previous waits: the current player is what playbackManager.queue goes by (3274).
    const t = await queue(songs(), { fixes: SCRIPT_FIXES });
    t.next();
    await wait(100);
    t.server.status = 0;
    t.previous();
    await wait(3000);
    t.pm.queue({ items: [songItem('later')] });
    await wait(1000);
    await t.back();
    check('queue: one added while a Previous waits: it is added, and the wait goes on', t.starts.join() === 'song1,song2,song1' && t.pm._playQueueManager.getPlaylist().length === 4, t.detail());
});
test('server-wait', async check => {
    const t = await waiting(songs(), { fixes: SCRIPT_FIXES });
    t.pm.pause(t.pm.getCurrentPlayer());
    const paused = await (async () => { const p = await waiting(songs(), { fixes: SCRIPT_FIXES }); p.pm.pause(p.pm.getCurrentPlayer()); await p.back(); return p.lastElement().paused; })();
    t.next();
    await t.back();
    check('a Pause while a song waits: it comes paused; and playing, with Next pressed since', paused && t.starts.length === 2 && !t.lastElement().paused, paused + ' ' + t.lastElement().paused + ' ' + t.detail());
});
test('server-wait', async check => {
    const t = await waiting(songs(), { fixes: SCRIPT_FIXES });
    t.pm.pause(t.pm.getCurrentPlayer());
    t.pm.removeFromPlaylist([t.pm._playQueueManager.getPlaylist()[1].PlaylistItemId]);
    await t.back(5000);
    check('a Pause while a song waits, then that song removed: the one after comes paused', t.starts.join() === 'song1,song3' && t.lastElement().paused, t.lastElement().paused + ' ' + t.detail());
});
test('server-wait', async check => {
    // A pick on its way (its intros, a bitrate test) as the server answers the held request.
    for (const [name, fixes] of EVERY) {
        for (const [what, fails, expected] of [['plays', false, 'song1,picked'], ['fails: the queue goes on', true, 'song1,song2']]) {
            const t = await waiting(songs(), { fixes }), gate = fails ? 'items' : 'precheck';
            t.pm.hold(gate);
            const played = t.pm.play(fails ? { ids: ['picked'], serverId: 'srv1' } : { items: [filmItem('picked')] });
            Promise.resolve(played).catch(() => {});
            await t.back(6000);
            const waits = t.starts.length === 1;
            t.pm.unhold(gate);
            t.pm.release(...[gate].concat(fails ? new Error('refused') : []));
            await wait(5000);
            check('a pick on its way as the server is back, ' + name + ': it ' + what, waits && t.starts.join() === expected && !t.said(), waits + ' ' + t.detail());
        }
    }
});
test('server-wait', async check => {
    // A photo or a book whose player never says it plays (its import failed); a pick as the five minutes end.
    const photo = await waiting(songs());
    photo.pm.hold('items');
    photo.pm.play({ ids: ['photo1'], serverId: 'srv1' });
    await photo.back(20000);
    check('a play that never settles while a song waits: the song plays all the same', photo.starts.join() === 'song1,song2', photo.detail());
    const two = await waiting(songs());
    two.pm.hold('precheck');
    pick(two, filmItem('picked'));
    await wait(10);
    Promise.resolve(two.pm.play({ items: [{ Id: 'photo1', Type: 'Photo', MediaType: 'Photo', ServerId: 'srv1' }] })).catch(() => {});
    await two.back(5000);
    two.pm.release('precheck');
    await wait(5000);
    check('a photo opened with a pick on its way: the pick plays', two.starts.join() === 'song1,picked', two.detail());
    const late = await waiting(songs(), {}, 292000);
    late.pm.hold('precheck');
    pick(late, filmItem('picked'));
    await late.back(10000);
    late.pm.release('precheck');
    await wait(5000);
    check('a pick on its way as the five minutes end: no message, it plays', late.starts.join() === 'song1,picked' && !late.said(), late.detail());
});
test('server-wait', async check => {
    // An entry tapped, the one a Next pressed twice already waits for.
    const t = await waiting(songs());
    t.next();
    t.tap(1);
    await wait(5000);
    t.pm.queueNext({ items: [songItem('sooner')] });
    await t.back(5000);
    check('queue: an entry tapped, another then put before it: the one tapped plays', t.starts.join() === 'song1,song2', t.detail());
});
test('server-wait', async check => {
    // What was asked for in the queue waits for the server, then Next or Previous: counted from it, a minute on too, and
    // carried out as it starts (next-twice).
    const remove = i => t => t.pm.removeFromPlaylist([t.pm._playQueueManager.getPlaylist()[i - 1].PlaylistItemId]);
    const pickOf = i => t => t.tap(i - 1), minute = () => wait(55000), next = t => t.next(), previous = t => t.previous();
    for (const [name, moves, want] of [
        ['entry 4 picked, then Next', [pickOf(4), next], 'song5'],
        ['entry 2 picked, then Next', [pickOf(2), next], 'song3'],
        ['entry 4 picked, a minute, then Previous', [pickOf(4), minute, previous], 'song3'],
        ['entry 4 picked while Next\'s waits, then Next', [next, pickOf(4), next], 'song5'],
        ['entry 3 picked, Next, then Previous', [pickOf(3), next, previous], 'song3'],
        ['entry 2 picked, then Next twice', [pickOf(2), next, next], 'song4'],
        ['entry 2 picked, then a key held down: two at most', [pickOf(2), t => { for (let i = 0; i < 20; i++) { t.next(); } }], 'song4'],
        ['entry 5 picked, then Next: nothing after it', [pickOf(5), next], 'song5'],
        ['Next, then Previous: back where it was', [next, previous], 'song1'],
        ['entry 4 picked, Next, and that entry removed: the queue\'s next one', [pickOf(4), next, remove(4)], 'song2'],
        ['entry 4 picked, Previous, and that entry removed: the queue\'s next one', [pickOf(4), previous, remove(4)], 'song2'],
        ['Next, Previous, and Next', [next, previous, next], 'song2'],
        ['Next pressed twice, then Previous', [next, next, previous], 'song1'],
        ['Previous from a picked one, then again', [pickOf(4), previous, previous], 'song2']
    ]) {
        const t = await five();
        t.server.status = 0;
        for (const move of moves) { await move(t); await wait(5000); }
        await t.back(5000);
        check('queue: ' + name + ', each as what came before waits: ' + want + ' is what plays', t.starts[t.starts.length - 1] === want && !t.said(), t.detail());
    }
    // Pressed before the first request has failed, and again once it waits.
    const mixed = await five();
    mixed.server.status = 'silence';
    mixed.next(); await wait(100); mixed.previous(); await wait(100);
    mixed.server.status = 0; await wait(25000);
    mixed.next(); await wait(1000);
    await mixed.back(5000);
    check('queue: Next and Previous before it waits, Next once it does: song2 is what plays', mixed.starts.join() === 'song1,song2', mixed.detail());
    for (const i of [1, 3, 4]) {
        const now = await five();
        now.server.status = 0;
        now.tap(i); await wait(5000);
        const asked = now.asked.length;
        now.next(); await wait(50);
        check('queue: entry ' + (i + 1) + ' picked, waiting, then Next: it is asked for at once', now.asked.length === asked + 1 && now.asked[asked] === 'song' + (i + 1), now.detail());
    }
    // The server back after a minute, and Next before the song has started: the load is a new one from there.
    const late = await five();
    late.server.status = 0;
    late.tap(2); await wait(60000);
    late.media.defaultDuration = undefined; // its file loads until told otherwise
    await late.back(3000);
    const loading = late.starts.join();
    late.next(); await wait(100);
    late.media.defaultDuration = 180; late.media.metadata(late.lastElement(), 180); await wait(3000);
    check('queue: an entry picked, a minute\'s wait, then Next as it loads: the one after it', loading === 'song1' && late.starts.join() === 'song1,song3,song4', loading + ' ' + late.detail());
});
test('server-wait', async check => {
    // An entry clicked, and again as it waits.
    for (const [name, fixes] of EVERY) {
        const t = await queue(songs(), { fixes });
        t.server.status = 0;
        t.tap(2); await wait(5000); t.tap(2); await wait(5000);
        await t.back(5000);
        check(`queue: an entry clicked again as it waits for the server: it plays (${name})`, t.starts.join() === 'song1,song3' && !t.said(), t.detail());
    }
});
test('server-wait', async check => {
    // Answered at the first ask, with a play on its way that never settles: nothing waited, so nothing is asked again.
    const t = await queue(songs()), asked = t.asked.length;
    t.server.fetch = () => wait(50).then(() => fetched(200));
    t.next();
    await wait(10);
    t.pm.hold('items');
    t.pm.play({ ids: ['photo1'], serverId: 'srv1' });
    await wait(5000);
    check('a server that answers at once: nothing asked twice, whatever is picked', t.asked.length === asked + 1 && t.starts.join() === 'song1,song2', t.detail());
});
test('server-wait', async check => {
    // A web trailer: an address, no id. The fake has no player for it: jellyfin-web's throws on one that holds nothing (3617).
    for (const [name, fixes] of EVERY) {
        const t = await waiting(songs(), { fixes });
        Promise.resolve(t.pm.play({ items: [{ Name: 'Trailer', Url: 'https://www.youtube.com/watch?v=x', MediaType: 'Video', Type: 'Trailer', ServerId: 'srv1' }] })).catch(() => {});
        const free = !t.pm._currentPlayer;
        await t.back(5000);
        check('a web trailer while a song waits, ' + name + ': the player is let go, the wait over', free && t.starts.length === 1 && !t.starts.includes('song2'), free + ' ' + t.detail());
    }
});
test('server-wait', async check => {
    // next-stop keeps the item a Stop came for from playing, once: the request held here never comes to that.
    for (const ms of [5000, 1000]) {
        const t = await waiting(songs(), { fixes: SCRIPT_FIXES }, ms);
        t.stop();
        await wait(ms === 5000 ? 100 : 5000);
        t.server.status = 200;
        await wait(1000);
        pick(t, songItem('song1'));
        await wait(1000);
        t.pm.queue({ items: [songItem('song2')] });
        t.next();
        await wait(1000);
        check('stopped after ' + ms + ' ms, and the song before it picked again: Next plays the one that waited', t.starts.join() === 'song1,song1,song2', t.detail());
    }
});
test('server-wait', async check => {
    // The player that waits, current with nothing loaded, is no leftover of the Android app's (stale-player).
    const t = await waiting(songs(), { fixes: ['server-wait', 'stale-player'], app: true }, 60000);
    const kept = !!t.pm._currentPlayer && !appliedCount(t.w, 'stale-player');
    await t.back();
    check('a long wait, with stale-player: the player stays, nothing counted', kept && t.starts.join() === 'song1,song2', kept + ' ' + t.detail());
});
test('server-wait', async check => {
    // Theme songs aren't waited for: the next page has its own.
    const t = await queue(songs(), { fixes: SCRIPT_FIXES });
    t.pm.stop();
    await wait(1000);
    t.pm.play(Object.assign({ items: [songItem('theme1'), songItem('theme2')].map(i => Object.assign(i, { playOptions: Object.assign({}, THEME_PLAY) })) }, THEME_PLAY));
    await wait(1000);
    t.server.status = 0;
    const before = t.asked.length;
    t.media.finish(t.lastElement());
    await wait(5000);
    check('a theme\'s second song isn\'t waited for', t.starts.join() === 'song1,theme1' && t.asked.length === before + 1 && !t.notes.length, t.detail());
});
test('server-wait', async check => {
    // jellyfin-web gives the play up itself, as a second server's API client does after 30 s.
    const t = await waiting(songs());
    t.w.Events.trigger(t.pm, 'playbackcancelled');
    const asked = t.asked.length;
    await wait(10000);
    check('given up by jellyfin-web meanwhile: asked for no more', t.asked.length === asked, t.detail());
});
test('server-wait', async check => {
    // Full screen ends as the video player is destroyed (htmlVideoPlayer/plugin.js 1000).
    const t = await queue(shows());
    let destroyed = 0;
    const destroy = t.video.destroy;
    t.video.destroy = function () { destroyed++; return destroy.apply(this, arguments); };
    t.next();
    await wait(100);
    t.server.status = 0;
    t.next();
    await wait(3000);
    t.previous();
    await wait(3000);
    await t.back();
    check('Previous while an episode waits: the video player stays, and its full screen', !destroyed && t.starts.join() === 'show1,show2,show1', destroyed + ' ' + t.detail());
});
// ---------------------------------------------------------------- the next song's later requests

const albumSongs = () => songs().map(s => Object.assign(s, { AlbumId: 'album1' }));
const LATER = [['its album', 'album1'], ['its stream', 'stream']];
// Songs of an album, its server away from the next one's request for what on (its album, its stream): waiting for ms.
const goesAway = (what, opts, ms) => waiting(albumSongs(), Object.assign({ hls: true, only: [what] }, opts), ms);
test('server-wait', async check => {
    for (const [name, what] of LATER) {
        for (const status of [0, 503, 'silence']) {
            const t = await goesAway(what, { status }, 30000), waits = t.starts.length === 1 && !t.said() && t.notes.length === 1 && !t.spinner.on;
            await t.back(12500);
            check('later: the server gone (' + status + ') as the next song asks for ' + name + ': it waits, and plays', waits && t.starts.join() === 'song1,song2' && !t.said(), waits + ' ' + t.detail());
            const asked = t.asked.length;
            await wait(20000);
            t.server.only = null;
            t.next();
            await wait(100);
            check('later: and the queue goes on (' + name + ', ' + status + ')', t.starts.join() === 'song1,song2,song3' && asked < t.asked.length && !t.said(), t.detail());
        }
        const gone = await goesAway(what, { status: 404 }, 1000);
        check('later: a refusal of ' + name + ' is Jellyfin\'s', gone.asked.filter(a => a === what).length === 1 && !gone.notes.length, gone.detail());
        const long = await goesAway(what, {}, LIMIT + 10000), asked = long.asked.length;
        await wait(20000);
        check('later: given up after five minutes (' + name + ')', long.asked.length === asked, long.detail());
    }
});
test('server-wait', async check => {
    for (const [name, what] of LATER) {
        for (const [set, fixes] of EVERY) {
            const stopped = await goesAway(what, { fixes });
            stopped.stop();
            await wait(1000);
            const asked = stopped.asked.length, empty = !stopped.pm._currentPlayer;
            await stopped.back(20000);
            check('later, ' + set + ': a Stop while a song waits for ' + name + ' ends it', empty && stopped.starts.length === 1 && stopped.asked.length === asked && !stopped.said(), empty + ' ' + stopped.detail());
            pick(stopped, songItem('picked'));
            await wait(3000);
            check('later, ' + set + ': and something picked after it plays (' + name + ')', stopped.starts.join() === 'song1,picked', stopped.detail());
            const t = await goesAway(what, { fixes });
            t.server.status = 200;
            pick(t, songItem('picked'));
            await wait(5000);
            check('later, ' + set + ': something picked while a song waits for ' + name + ' plays alone', t.starts.join() === 'song1,picked' && !t.said(), t.detail());
            const next = await goesAway(what, { fixes });
            next.next();
            await next.back();
            check('later, ' + set + ': Next while a song waits for ' + name + ': that one plays', next.starts.join() === 'song1,song2' && !next.said(), next.detail());
        }
    }
    // A song that has started asks for nothing the fix holds: an album page's own request is the page's.
    const t = await queue(albumSongs(), { hls: true });
    t.next();
    await wait(1000);
    t.server.status = 0;
    const failed = await t.w.fetch('http://srv/Users/u1/Items/album1').then(() => false, () => true);
    check('later: a page asking for the album of what plays hears the failure itself', failed && !t.notes.length, t.detail());
});

test('server-wait', async check => {
    // The song's album is asked for once: a page that asks for it as well, while the song loads, hears for itself.
    for (const [name, end] of [['a Stop', t => t.stop()], ['something picked', t => pick(t, songItem('picked'))]]) {
        const t = await queue(albumSongs(), { hls: true });
        let asked = 0;
        t.media.defaultDuration = undefined; // its stream brings nothing
        t.server.fetch = what => (what === 'album1' && ++asked > 1 ? new Promise((yes, no) => { setTimeout(no, 4000, new TypeError('Failed to fetch')); }) : Promise.resolve({ status: 200, ok: true }));
        t.next();
        await wait(1000);
        let page = 'none';
        t.w.fetch('http://srv/Users/u1/Items/album1').then(() => { page = 'answered'; }, () => { page = 'refused'; });
        await wait(2000);
        end(t);
        await wait(9000);
        check('later: a page asking for the song\'s album meanwhile isn\'t left without an answer by ' + name, page === 'refused', page + ' ' + t.detail());
    }
    // Back, and slow: 30 s over each item.
    const slow = await waiting(songs(), { status: 503 }, 1000);
    slow.server.fetch = what => new Promise(yes => { setTimeout(yes, what === 'Enabled' ? 5 : 30000, { status: 200, ok: true }); });
    await wait(40000);
    check('next: a server that takes 30 s over it once it is back: it plays', slow.starts.join() === 'song1,song2' && !slow.said(), slow.detail());
});

// ---------------------------------------------------------------- Play pressed while the server is away

const picks = (t, id = 'picked', more) => { t.answer = 'none'; Promise.resolve(t.pm.play(Object.assign({ ids: [id], serverId: 'srv1' }, more))).then(() => { t.answer = 'played'; }, e => { t.answer = e; }); };
const listOf = n => Array.from({ length: n }, (x, i) => (i ? 'more' + i : 'picked'));
const playTheme = t => Promise.resolve(t.pm.play(Object.assign({ items: [songItem('theme')] }, THEME_PLAY)));
// Play pressed on an album or the like (over a song playing; opts.idle: with nothing playing), the server away.
async function pressed(opts = {}, ms = 5000) {
    const t = await queue(songs(), opts);
    if (opts.idle) { t.pm.stop(); await wait(1000); t.asked.length = 0; }
    t.server.status = opts.status == null ? 0 : opts.status;
    t.spinner.on = true; // jellyfin-web's, at the press
    picks(t, 'picked', opts.options);
    await wait(ms);
    return t;
}
test('server-wait', async check => {
    for (const [name, opts] of [['over a song', {}], ['with nothing playing', { idle: true }], ['with every fix', { fixes: SCRIPT_FIXES }], ['with the server starting', { status: 503 }]]) {
        const t = await pressed(opts), quiet = t.starts.length === 1 && t.notes.join('|') === NOTE && !t.spinner.on && !t.said() && (opts.idle || !t.lastElement().paused);
        await wait(100000);
        await t.back();
        check('play ' + name + ': it waits, a note said and no spinner, and starts once the server is back', quiet && t.starts.join() === 'song1,picked' && t.answer === 'played' && !t.said() && appliedCount(t.w, 'server-wait') === 1, quiet + ' ' + t.answer + ' ' + t.detail());
        const asked = t.asked.length;
        await wait(20000);
        check('play ' + name + ': once', t.starts.length === 2 && t.asked.length === asked, t.detail());
    }
});
test('server-wait', async check => {
    for (const [name, end] of [['a Stop', t => t.stop()], ['a Stop naming no player', t => t.pm.stop()]]) {
        const t = await pressed();
        end(t);
        await t.back(20000);
        check('play: ' + name + ' ends the wait', t.starts.length === 1 && t.answer instanceof t.w.TypeError, t.answer + ' ' + t.detail());
    }
    // The page's theme song plays, and jellyfin-web stops it as the page is left (stopIfPlaying, naming no player), or as the
    // new page's request is answered: a browser still gives that event (its loadend) to the promises it settles.
    const answered = t => { t.w.document.addEventListener('loadend', () => t.pm.stop()); t.w.document.dispatchEvent(new t.w.Event('loadend')); };
    for (const [when, stops] of [['as it is left', t => t.pm.stop()], ['in the turn of the new page\'s answer', answered]]) {
        const page = await queue(songs());
        page.pm.stop();
        await wait(1000);
        await playTheme(page);
        page.server.status = 0;
        picks(page);
        await wait(3000);
        stops(page);
        await page.back(10000);
        check('play: not the stop of a page\'s theme song ' + when, page.starts[page.starts.length - 1] === 'picked', page.answer + ' ' + page.detail());
    }
    // The same, the theme song stopped by the user's Stop key first: jellyfin-web's own stop still comes.
    const key = await queue(songs()), stopKey = () => key.pm.stop();
    key.pm.stop();
    await wait(1000);
    await playTheme(key);
    key.w.document.addEventListener('keydown', stopKey);
    key.w.document.dispatchEvent(new key.w.Event('keydown'));
    await wait(1000);
    key.server.status = 0;
    picks(key);
    await wait(3000);
    key.w.document.addEventListener('viewshow', stopKey);
    key.w.document.dispatchEvent(new key.w.Event('viewshow'));
    await wait(3000);
    const kept = key.answer === 'none';
    key.w.document.dispatchEvent(new key.w.Event('keydown'));
    await key.back(10000);
    check('play: nor once the user had stopped the theme song; their Stop key ends it', kept && key.starts[key.starts.length - 1] === 'theme' && key.answer instanceof key.w.TypeError, kept + ' ' + key.answer + ' ' + key.detail());
    // Its menu's Stop, the theme song playing.
    const menu = await queue(songs());
    menu.pm.stop();
    await wait(1000);
    await playTheme(menu);
    menu.server.status = 0;
    picks(menu);
    await wait(3000);
    const entry = menu.w.document.body.appendChild(menu.w.document.createElement('button'));
    entry.className = 'actionSheetMenuItem';
    entry.setAttribute('data-id', 'stopPlayback');
    entry.click();
    await wait(300); // the menu closes first
    menu.pm.stop();
    await menu.back(10000);
    check('play: a Stop in the menu of the bar ends it, a theme song playing', menu.starts[menu.starts.length - 1] === 'theme' && menu.answer instanceof menu.w.TypeError, menu.answer + ' ' + menu.detail());
    // The Stop of the Android app's notification: from outside the page, so no event.
    const app = await queue(songs(), { app: true });
    app.w.NavigationHelper = {}; // set before its playbackManager is (NavigationPlugin.js)
    app.w.NavigationHelper.playbackManager = app.pm;
    app.pm.stop();
    await wait(1000);
    await playTheme(app);
    app.server.status = 0;
    picks(app);
    await wait(3000);
    app.w.NavigationHelper.playbackManager.stop();
    await app.back(10000);
    check('play: a Stop in the Android app\'s notification ends it, a theme song playing', app.starts[app.starts.length - 1] === 'theme' && app.answer instanceof app.w.TypeError, app.answer + ' ' + app.detail());
    // A theme song that never played, the queue waiting: there is none to stop.
    const none = await waiting(songs());
    playTheme(none).catch(() => {});
    picks(none);
    await wait(3000);
    none.pm.stop();
    await none.back(20000);
    check('play: a Stop ends it after a theme song that was not played', none.starts.join() === 'song1', none.answer + ' ' + none.detail());
    const idle = await pressed({ idle: true });
    idle.pm.stop();
    await idle.back(20000);
    check('play: so does one with nothing playing', idle.starts.length === 1, idle.detail());
    const twice = await queue(songs());
    twice.pm.stop();
    await wait(1000);
    await playTheme(twice);
    await twice.pm.play({ items: [songItem('other')] });
    await wait(1000);
    twice.server.status = 0;
    picks(twice);
    await wait(3000);
    twice.pm.stop();
    await twice.back(10000);
    check('play: but the user\'s, once something else has started after a theme song', twice.starts[twice.starts.length - 1] === 'other', twice.detail());
    const two = await pressed();
    picks(two, 'other');
    await wait(5000);
    await two.back(20000);
    check('play: something else picked takes its place', two.starts.join() === 'song1,other', two.detail());
    const long = await pressed({}, LIMIT + 5000), asked = long.asked.length;
    await long.back(20000);
    check('play: given up after five minutes, with a word', long.notes.length === 2 && /Press Play again/.test(long.notes[1]) && long.starts.length === 1 && long.asked.length === asked && long.answer instanceof long.w.TypeError, long.detail());
    const theme = await pressed({ idle: true });
    playTheme(theme).catch(() => {});
    await theme.back(10000);
    check('play: a page\'s theme song doesn\'t end the wait', theme.starts[theme.starts.length - 1] === 'picked', theme.detail());
});
test('server-wait', async check => {
    // Pressed soon after another wait's note: the press has its own.
    const t = await waiting(songs());
    t.server.status = 0;
    picks(t);
    await wait(5000);
    check('play: the note is said for the press, however soon after another', t.notes.length === 2, t.detail());
    await t.back(6000);
    check('play: picked while the next song waits: it plays, and that song never does', t.starts.join() === 'song1,picked' && !t.said(), t.detail());
    // The song playing ends meanwhile.
    const ends = await pressed();
    ends.media.finish(ends.lastElement());
    await wait(5000);
    await ends.back(6000);
    check('play: the song before it ends meanwhile: the pick plays, not the next one', ends.starts.join() === 'song1,picked' && !ends.said(), ends.detail());
    // The pick turns out to be gone: the queue goes on.
    const gone = await waiting(songs());
    picks(gone);
    await wait(3000);
    gone.server.fetch = what => Promise.resolve({ status: what === 'items' ? 404 : 200, ok: true });
    await wait(8000);
    check('play: a pick the server then refuses leaves the queue to go on', gone.starts.join() === 'song1,song2' && gone.answer.status === 404, gone.answer + ' ' + gone.detail());
});
test('server-wait', async check => {
    for (const [name, opts, status, before] of [
        ['refused with 404', {}, 404], ['refused with 500', {}, 500], ['another plugin\'s play', { aspectRatio: 'other-1' }, 0],
        ['a SyncPlay group\'s', {}, 0, x => { x.pm.syncPlayEnabled = true; }]
    ]) {
        const x = await queue(songs());
        if (before) { before(x); }
        x.server.status = status;
        picks(x, 'picked', opts);
        await wait(5000);
        check('play: ' + name + ' is left alone', x.asked.join() === 'items' && x.answer !== 'none' && !x.notes.length, x.answer + ' ' + x.detail());
    }
});
test('server-wait', async check => {
    // A row of a long list: its items are asked for 40 at a time, all in the play's own turn.
    const ids = listOf(100);
    const t = await pressed({ options: { ids } }), notes = t.notes.length;
    await wait(60000);
    await t.back(5000);
    check('play: a row of a list of 100: it waits, and plays', t.starts.join() === 'song1,picked' && notes === 1 && t.notes.length === 1 && appliedCount(t.w, 'server-wait') === 1, notes + ' ' + t.answer + ' ' + t.detail());
    const stopped = await pressed({ options: { ids } });
    stopped.stop();
    await wait(1000);
    const asked = stopped.asked.length;
    await stopped.back(20000);
    check('play: and a Stop ends it all', stopped.starts.length === 1 && stopped.asked.length === asked, asked + ' ' + stopped.asked.length);
    // A play that says nothing of when it settles, as another script may have made it.
    const mute = await queue(songs(), { mute: true });
    mute.server.status = 0;
    mute.pm.play({ ids: ['picked'], serverId: 'srv1' });
    await wait(3000);
    mute.pm.play({ ids: ['other'], serverId: 'srv1' });
    await wait(3000);
    await mute.back(5000);
    check('play: one that answers with no promise is held, and ended by the next, too', mute.starts.join() === 'song1,other', mute.detail());
    const others = await pressed({ other: true, status: 200 }, 500);
    check('play: another script\'s request in its turn is its own', others.starts.join() === 'song1,picked', others.detail());
    const reports = await pressed({ reports: true });
    await reports.back(5000);
    check('play: waits too with a report of the fixes\' own sent in its turn', reports.starts.join() === 'song1,picked', reports.detail());
});
test('server-wait', async check => {
    // The server has just started, and takes 15 s over each answer.
    const t = await waiting(songs(), { status: 503 }, 3000);
    t.server.fetch = () => new Promise(yes => { setTimeout(yes, 15000, { status: 200, ok: true }); });
    await wait(50000);
    check('next: a server slow to answer after a refusal is heard', t.starts.join() === 'song1,song2' && !t.said(), t.detail());
});
test('server-wait', async check => {
    // The answers come while the ping is out, which then fails: what reads them is left alone.
    const t = await queue(songs()), answer = { status: 200, ok: true };
    t.server.fetch = what => new Promise((yes, no) => { setTimeout(what === 'Enabled' ? no : yes, { Enabled: 3000, items: 12000 }[what] || 5, answer); });
    picks(t, 'picked', { ids: listOf(100) });
    await wait(14000);
    const aborted = t.signals.filter(signal => signal && signal.aborted).length;
    check('play: a list answered as the server is asked whether it is there: not given up', t.starts.join() === 'song1,picked' && !aborted, aborted + ' ' + t.detail());
});
// A Shuffle with a filter on, of two albums, the server away; ms after it.
async function filteredShuffle(ms = 20000) {
    const t = await queue(songs(), { fixes: ['server-wait', 'filtered-play'] });
    Object.assign(t.pm, {
        translateItemsForPlayback: async items => items,
        getItemsForPlayback: (id, q) => t.w.fetch('http://srv/Users/u1/Items?ParentId=' + q.ParentId).then(res => (res.status < 400 ? { Items: [songItem('of-' + q.ParentId)] } : Promise.reject(res)))
    });
    t.server.status = 0;
    t.spinner.on = true;
    picks(t, undefined, { ids: undefined, items: ['a', 'b'].map(Id => ({ Id, Type: 'MusicAlbum', IsFolder: true, ServerId: 'srv1' })), queryOptions: { ParentId: 'lib', SortBy: ['Random'] } });
    await wait(ms);
    return t;
}
test('server-wait', async check => {
    // Shuffle with a filter on, two albums: filtered-play asks for their songs, and calls play after.
    const t = await filteredShuffle(), waits = t.starts.length === 1 && t.notes.join('|') === NOTE && !t.spinner.on;
    await t.back();
    check('play: a filtered Shuffle waits too, and plays all of it', waits && t.starts.length === 2 && /^of-/.test(t.starts[1]) && t.pm._playQueueManager.getPlaylist().length === 2, waits + ' ' + t.answer + ' ' + t.detail());
    const stopped = await filteredShuffle();
    stopped.stop();
    await stopped.back(10000);
    check('play: and a Stop ends it', stopped.starts.length === 1 && stopped.answer instanceof stopped.w.TypeError, stopped.answer + ' ' + stopped.detail());
});
// A press on a page that asks for a list first, and plays it once it comes: opts.el, what is clicked (its attributes);
// opts.menu, an entry of a menu clicked before.
async function pressedOn(opts) {
    const t = await queue(songs()), url = 'http://srv' + (opts.url || '/Playlists/p1/Items?UserId=u1');
    t.server.status = 0;
    const ask = () => t.w.fetch(url).then(res => (res.status < 400 ? t.pm.play({ items: [songItem('listed'), songItem('second')] }) : Promise.reject(res))).catch(e => { t.failed = e; });
    const el = t.w.document.body.appendChild(t.w.document.createElement('button'));
    Object.entries(opts.el || {}).forEach(([name, value]) => el.setAttribute(name, value));
    if (opts.later) { el.addEventListener('click', () => { setTimeout(ask, 300); }); } else { el.addEventListener('click', ask); }
    el.click();
    await wait(5000);
    return t;
}
test('server-wait', async check => {
    for (const [name, opts] of [
        ['a song in a playlist', { el: { class: 'listItem itemAction', 'data-action': 'playallfromhere' } }],
        ['"Play from here" in its menu', { el: { class: 'actionSheetMenuItem', 'data-id': 'playallfromhere' }, later: true }],
        ['a list\'s Play', { el: { class: 'btnPlay' }, url: '/Users/u1/Items?Limit=300' }],
        ['a tab\'s Play All', { el: { class: 'btnPlayAll' }, url: '/Users/u1/Items/lib' }],
        ['a list\'s Shuffle', { el: { class: 'btnShuffle' }, url: '/Users/u1/Items?SortBy=Random' }],
        ['a list of artists\'s Play', { el: { class: 'btnPlay' }, url: '/Artists?UserId=u1' }],
        ['a list of recordings\' Play', { el: { class: 'btnPlay' }, url: '/LiveTv/Recordings?UserId=u1' }],
        ['an instant mix from a card', { el: { class: 'card itemAction', 'data-action': 'instantmix' }, url: '/Items/a1/InstantMix?UserId=u1' }],
        ['an instant mix', { later: true, url: '/Items/a1/InstantMix?UserId=u1' }]
    ]) {
        const t = await pressedOn(opts), waits = t.starts.length === 1 && t.notes.join('|') === NOTE;
        await t.back();
        check('press: ' + name + ' waits, and plays', waits && t.starts.join() === 'song1,listed' && !t.failed, waits + ' ' + t.failed + ' ' + t.detail());
        const stopped = await pressedOn(opts);
        stopped.stop();
        await stopped.back(10000);
        check('press: ' + name + ': a Stop ends it', stopped.starts.length === 1 && !!stopped.failed, stopped.detail());
    }
    for (const [name, opts] of [
        ['a card opened', { el: { class: 'itemAction', 'data-action': 'link' }, url: '/Users/u1/Items/a1' }],
        ['a menu\'s other entry', { el: { class: 'actionSheetMenuItem', 'data-id': 'edit' }, later: true, url: '/Users/u1/Items/a1' }],
        ['a list\'s next page', { el: { class: 'btnNextPage' }, url: '/Users/u1/Items?StartIndex=100' }]
    ]) {
        const t = await pressedOn(opts);
        check('press: ' + name + ' is left alone', !!t.failed && !t.notes.length && t.asked.length === 1, t.detail());
    }
});
test('server-wait', async check => {
    // "Play from here" of a page's own list calls play at once: the queue's next request isn't taken for its.
    const t = await queue(songs());
    t.server.status = 0;
    const entry = t.w.document.body.appendChild(t.w.document.createElement('button'));
    entry.className = 'actionSheetMenuItem';
    entry.setAttribute('data-id', 'playallfromhere');
    entry.addEventListener('click', () => picks(t));
    entry.click();
    await wait(1000);
    t.media.finish(t.lastElement());
    await wait(5000);
    const waits = t.answer === 'none';
    await t.back(6000);
    check('press: "Play from here" that plays at once: it waits on as the song before it ends, and plays', waits && t.starts.join() === 'song1,picked' && !t.said(), waits + ' ' + t.detail());
});
test('server-wait', async check => {
    // Jellyfin as it starts: its ping is answered, the rest refused.
    for (const [name, press] of [['the next song', t => t.next()], ['a Play', t => picks(t)], ['a filtered Shuffle', null]]) {
        const t = press ? await queue(songs()) : await filteredShuffle(1000);
        let up = false;
        t.server.fetch = what => fetched(up || what === 'Ping' ? 200 : 503);
        if (press) { press(t); }
        await wait(20000);
        const waits = t.starts.length === 1 && !t.said() && t.notes.join('|') === NOTE;
        up = true;
        await wait(3000);
        check('a server still starting: ' + name + ' waits, and plays', waits && t.starts.length === 2 && !t.said() && !t.pm.errors.length, waits + ' ' + t.detail());
    }
    // Refused in passing with the server there, then away, then refused once more as it returns.
    for (const [name, gone] of [['away', 0], ['silent', 'silence']]) {
        const t = await queue(songs());
        let refuse = 1, away = false;
        t.server.fetch = what => fetched(away ? gone : what === 'song2' && refuse-- > 0 ? 502 : 200);
        t.next();
        await wait(100);
        away = true;
        await wait(120000);
        refuse = 1;
        away = false;
        await wait(25000);
        check('next: refused once, ' + name + ' for a while, and refused once more: it plays', t.starts.join() === 'song1,song2' && !t.said(), t.detail());
    }
});
test('server-wait', async check => {
    // The next song refused by a proxy each time, as a pick is on its way, or once it is out of the queue.
    const t = await queue(songs());
    t.server.fetch = what => wait(what === 'items' ? 9000 : 5).then(() => fetched(what === 'song2' ? 502 : 200));
    t.next();
    await wait(1000);
    picks(t);
    await wait(20000);
    check('next: refused each time as a pick is on its way: the pick plays, no error', t.starts.join() === 'song1,picked' && !t.said(), t.detail());
    const out = await queue(songs());
    out.server.fetch = what => fetched(what === 'song2' ? 502 : 200);
    out.next();
    await wait(1000);
    out.pm.removeFromPlaylist([out.pm._playQueueManager.getPlaylist()[1].PlaylistItemId]);
    await wait(5000);
    check('next: refused each time, and taken out of the queue: the one after it plays', out.starts.join() === 'song1,song3' && !out.said(), out.detail());
});
test('server-wait', async check => {
    // The menu's entry picked as the queue's next item waits: the fix's own ping isn't the press.
    const t = await waiting(songs(), { status: 'silence' }, 1000), url = 'http://srv/Playlists/p1/Items?UserId=u1';
    const entry = t.w.document.body.appendChild(t.w.document.createElement('button'));
    entry.className = 'actionSheetMenuItem';
    entry.setAttribute('data-id', 'playallfromhere');
    await wait(8900);
    entry.click();
    await wait(300); // the ping goes in it
    t.w.fetch(url).then(res => (res.status < 400 ? t.pm.play({ items: [songItem('listed')] }) : Promise.reject(res))).catch(() => {});
    await wait(5000);
    await t.back(25000);
    check('press: "Play from here" as the next song waits: it plays, not that song', t.starts.join() === 'song1,listed' && !t.said(), t.detail());
});
test('server-wait', async check => {
    // A list a proxy gives up each time, the server there: Jellyfin's, soon. In a filtered Shuffle, left out.
    const gone = { status: 504, ok: false }, fine = { status: 200, ok: true };
    const t = await queue(songs());
    t.server.fetch = what => Promise.resolve(what === 'items' ? gone : fine);
    picks(t);
    await wait(10000);
    const said = p => p.notes.length === 1 && /^The server took too long/.test(p.notes[0]) && !p.spinner.on;
    check('play: a list the server\'s proxy refuses each time: left to Jellyfin, and said', t.answer.status === 504 && t.starts.length === 1 && said(t), t.answer + ' ' + t.notes + ' ' + t.detail());
    const slow = await queue(songs());
    slow.server.fetch = what => new Promise(yes => { setTimeout(yes, what === 'items' ? 60000 : 5, what === 'items' ? gone : fine); });
    picks(slow);
    await wait(75000);
    check('play: the same after a minute each time', slow.answer.status === 504 && said(slow), slow.answer + ' ' + slow.notes + ' ' + slow.detail());
    const next = await queue(songs());
    next.server.fetch = what => Promise.resolve(what === 'song2' ? gone : fine);
    next.next();
    await wait(10000);
    check('next: an item the server\'s proxy refuses each time: Jellyfin says so', next.said() === 'ErrorDefault', next.detail());
    const mixed = await filteredShuffle();
    mixed.server.fetch = (what, init, url) => Promise.resolve(/ParentId=a/.test(url) ? gone : fine);
    await wait(6000);
    check('play: in a filtered Shuffle, the rest plays', mixed.starts[1] === 'of-b', mixed.answer + ' ' + mixed.detail());
    // Another device picked, and something played there, while it waits: no spinner left.
    for (const [name, press] of [['a filtered Shuffle', filteredShuffle], ['a Play', ms => pressed({}, ms)]]) {
        const cast = await press(1000), shown = cast.spinner.on;
        const here = cast.pm.getCurrentPlayer;
        cast.pm.getCurrentPlayer = () => ({ isLocalPlayer: false, name: 'tv' });
        cast.spinner.show = () => {}; // as jellyfin-web leaves it for a play there (playbackmanager.js 2118-2125)
        Promise.resolve(cast.pm.play({ ids: ['photo1'] })).catch(() => {});
        await wait(1000);
        cast.pm.getCurrentPlayer = here;
        check('play: ' + name + ' given up for a play on another device: no spinner left', shown && !cast.spinner.on, shown + ' ' + cast.detail());
    }
});
test('server-wait', async check => {
    // A Stop just after a Next whose request hangs, the server there: nothing starts after it.
    const t = await queue(songs()), answer = { status: 200, ok: true };
    t.server.fetch = what => (what === 'song2' && t.asked.length < 2 ? new Promise(() => {}) : Promise.resolve(answer));
    t.next();
    await wait(3000);
    t.stop();
    await wait(30000);
    check('next: a Stop while its request hangs, the server there: nothing starts after it', t.starts.length === 1 && t.asked.length === 1, t.detail());
});
test('server-wait', async check => {
    // The album's page opened before the song has asked for its album (its playback info on the way): each hears its own.
    const t = await queue(albumSongs(), { between: 1000 });
    let page = 'none';
    t.w.document.addEventListener('viewshow', () => {
        t.w.fetch('http://srv/Users/u1/Items/album1').then(() => { page = 'answered'; }, () => { page = 'refused'; });
    });
    t.next();
    await wait(500);
    viewEvent(t.w.document.body, 'viewshow');
    await wait(200);
    const answered = page;
    t.server.status = 0;
    await wait(5000);
    const waits = !t.said() && t.starts.length === 1;
    await t.back(4000);
    check('later: a page that asks for the album first: the song still waits for its own', waits && t.starts.join() === 'song1,song2' && answered === 'answered', answered + ' ' + waits + ' ' + t.detail());
});
test('server-wait', async check => {
    // A request that hangs on a connection that died (jellyfin-web's API client sets its requests no limit).
    const never = () => new Promise(() => {});
    for (const [name, away] of [['back soon', 5000], ['back later', 60000]]) {
        const t = await queue(songs());
        t.server.fetch = never;
        t.spinner.on = true;
        picks(t);
        await wait(away);
        const quiet = t.starts.length === 1 && t.notes.length === (away > 30000 ? 1 : 0) && t.spinner.on === away < 30000;
        t.server.fetch = null;
        await t.back(13000);
        check('play: its request hangs, the server ' + name + ': it plays', quiet && t.starts.join() === 'song1,picked' && !t.said(), quiet + ' ' + t.answer + ' ' + t.detail());
    }
    // Shuffle in a big library: the server is there, and takes its time.
    const answer = { status: 200, ok: true };
    for (const [name, takes, by, tries, ids] of [['a list', 28, 29, 2], ['a longer one', 45, 46, 3], ['one of 160', 45, 46, 7, listOf(160)], ['one of 300', 45, 101, 24, listOf(300)]]) {
        const slow = await queue(songs());
        slow.server.fetch = what => new Promise(yes => { setTimeout(yes, what === 'items' ? takes * 1000 : 5, answer); });
        slow.spinner.on = true;
        picks(slow, 'picked', ids && { ids });
        await wait((takes - 1) * 1000);
        const said = slow.notes.length + ' ' + slow.spinner.on;
        await wait((by - takes + 1) * 1000);
        check('play: ' + name + ' the server takes ' + takes + ' s over: no word of a lost connection, asked for seldom, and it plays', said === '0 true' && !slow.notes.length && slow.starts.join() === 'song1,picked' && slow.asked.filter(what => what === 'items').length <= tries, said + ' ' + slow.detail());
    }
    // Two in a row whose connections die.
    const again = await queue(songs());
    again.server.fetch = what => (what === 'items' && again.asked.filter(x => x === 'items').length < 3 ? never() : Promise.resolve(answer));
    picks(again);
    await wait(40000);
    check('play: asked for again after two that hang', again.starts.join() === 'song1,picked', again.detail());
    // Lists asked for in several requests, over a browser's six connections, all dead (some taken by others): let go of.
    for (const [ids, others] of [[300, 0], [160, 2], [120, 3], [80, 4]]) {
        let dead = true, busy = others;
        const queued = [], full = await queue(songs());
        const next = () => { while (busy < 6 && queued.length) { busy++; queued.shift()(); } };
        full.server.fetch = (what, init) => new Promise(yes => {
            const free = () => { busy--; next(); };
            const go = () => {
                if (!dead) { yes(answer); free(); return; }
                if (init.signal) { init.signal.addEventListener('abort', free); }
            };
            queued.push(go);
            if (init.signal) { init.signal.addEventListener('abort', () => { if (queued.includes(go)) { queued.splice(queued.indexOf(go), 1); } }); }
            next();
        });
        picks(full, 'picked', { ids: listOf(ids) });
        await wait(15000);
        dead = false;
        await wait(12000);
        check('play: a list of ' + ids + ' whose requests took all of the browser\'s connections: let go of, and it plays', full.starts.join() === 'song1,picked', busy + ' ' + full.detail());
    }
    // Eight requests that hang, then a server that takes 45 s over each: the try that gets somewhere is let finish.
    const parts = await queue(songs());
    let sent = 0;
    parts.server.fetch = what => (what === 'items' && ++sent <= 8 ? never() : new Promise(yes => { setTimeout(yes, what === 'items' ? 45000 : 5, answer); }));
    picks(parts, 'picked', { ids: listOf(300) });
    await wait(102000);
    check('play: a try that some of the answers came to is not given up', parts.starts.join() === 'song1,picked' && !parts.notes.length, parts.detail());
    // The connection works again after 12 s: heard of by the browser, or not.
    for (const online of [false, true]) {
        const t = await queue(songs());
        let there = false;
        t.server.fetch = () => new Promise(yes => { if (there) { setTimeout(yes, 100, answer); } });
        picks(t);
        await wait(online ? 3000 : 12000);
        there = true;
        if (online) { t.w.dispatchEvent(new t.w.Event('online')); }
        await wait(online ? 1000 : 11000);
        check('play: its request hangs, the connection back ' + (online ? 'and said to be' : 'at 12 s') + ': it plays soon', t.starts.join() === 'song1,picked', t.detail());
    }
    // The connection that carried it died, the server there all along.
    const lost = await queue(songs());
    lost.server.fetch = what => (what === 'items' && lost.asked.length === 1 ? never() : Promise.resolve(answer));
    picks(lost);
    await wait(12000);
    check('play: asked for again on a connection that works', lost.starts.join() === 'song1,picked' && !lost.notes.length, lost.detail());
    const hung = await queue(songs());
    hung.server.fetch = what => (what === 'items' ? never() : Promise.resolve(answer)); // the server there: the list is asked for anew
    picks(hung);
    await wait(200000);
    const lists = hung.signals.filter((signal, i) => hung.asked[i] === 'items'), open = lists.filter(signal => !signal || !signal.aborted).length;
    hung.stop();
    check('play: requests that hang are given up as another is made, but for the first and the last two', hung.asked.filter(what => what === 'items').length > 3 && open <= 3 && lists.every(signal => signal.aborted), hung.asked.length + ' ' + open);
    const fresh = await queue(songs());
    fresh.server.fetch = never;
    picks(fresh);
    await wait(25000);
    fresh.stop();
    const stopped = await queue(songs());
    stopped.server.fetch = never;
    stopped.spinner.on = true;
    picks(stopped);
    await wait(5000);
    stopped.stop();
    await wait(1000);
    const over = stopped.answer instanceof stopped.w.TypeError && !stopped.spinner.on;
    stopped.server.fetch = null;
    await wait(20000);
    check('play: asked for again past the browser\'s cache, which would keep it behind the one that hangs', fresh.caches.length > 1 && fresh.caches.slice(1).every(cache => cache === 'no-store'), fresh.caches.join());
    check('play: a Stop ends one that hangs, and its spinner', over && stopped.starts.length === 1, over + ' ' + stopped.detail());
    const book = await pressed();
    Promise.resolve(book.pm.play({ items: [songItem('other')], aspectRatio: 'other-1' })).catch(() => {});
    await book.back(10000);
    check('play: another plugin\'s play takes its place too', !book.starts.includes('picked'), book.detail());
});
test('server-wait', async check => {
    const t = await playing([503, 200], { fixes: ['wake-audio'] }), s = await segmentAsked(() => 503, { fixes: ['wake-audio'] });
    t.media.fail(t.el, 2);
    await wait(2500);
    check('off: both failures are Jellyfin\'s', s.heard.join() === 'error 503' && t.pm.errors.length === 1 && !t.asked.length, s.heard.join() + ' ' + t.heard());
    const next = await waiting(songs(), { fixes: ['wake-audio'] }, 100);
    check('off: so is the next item\'s', next.said() === 'ErrorDefault' && next.asked.length === 1, next.detail());
    const play = await pressed({ fixes: ['wake-audio'] });
    check('off: and a Play\'s', play.asked.join() === 'items' && play.answer instanceof play.w.TypeError && play.spinner.on, play.detail());
});
