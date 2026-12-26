// ================================================================== server-wait
'use strict';
const { appliedCount, appliedDetails, filmItem, jellyfinPlayback, setup, songItem, test, until, wait } = require('../shared');

// hls.js's segment loader as 1.6.16 has it (src/utils/xhr-loader.ts), its requests answered by answer(url): a status.
// Its fragment loader hands it a policy with the retries taken out (loader/fragment-loader.ts).
function hlsWith(answer) {
    const asked = [];
    class XhrLoader {
        load(context, options, callbacks) { Object.assign(this, { context, options, callbacks, retries: 0 }); this.loadInternal(); }
        loadInternal() {
            const url = this.context.url;
            asked.push(url);
            this.request = setTimeout(() => {
                const code = answer(url), policy = this.options.loadPolicy.errorRetry;
                if (code >= 200 && code < 300) {
                    this.callbacks.onSuccess({ code });
                } else if (policy && policy.shouldRetry(policy, this.retries, false, { url, code })) {
                    const delay = Math.min((policy.backoff === 'linear' ? 1 : 2 ** this.retries) * policy.retryDelayMs, policy.maxRetryDelayMs);
                    this.retries++;
                    this.request = setTimeout(() => this.loadInternal(), delay);
                } else {
                    this.callbacks.onError({ code });
                }
            }, 1);
        }
        abort() { clearTimeout(this.request); }
        destroy() { this.abort(); this.callbacks = null; }
    }
    return { Hls: { DefaultConfig: { loader: XhrLoader, fLoader: undefined } }, asked };
}
const SEGMENT = 'http://srv/videos/f1/hls1/main/12.mp4?api_key=k';
// A film playing through hls.js (the player's _hlsPlayer), and its next segment asked for as hls.js's fragment loader
// does. heard: what jellyfin-web would hear of it. opts.before(t): just before.
async function segmentAsked(answer, opts = {}) {
    const hls = hlsWith(answer), t = await playing([200], { film: true, fixes: opts.fixes }), heard = [];
    t.w.Hls = hls.Hls;
    const config = Object.assign({}, hls.Hls.DefaultConfig), loader = new (config.fLoader || config.loader)(config);
    t.video._hlsPlayer = { config, destroy() {} };
    if (opts.before) { opts.before(t); }
    loader.load({ url: opts.url || SEGMENT }, { loadPolicy: { maxLoadTimeMs: 120000, errorRetry: null, timeoutRetry: null } }, { onSuccess: () => heard.push('loaded'), onError: e => heard.push('error ' + e.code) });
    return { w: t.w, heard, loader, asked: hls.asked };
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
    // The server stopping ends a conversion first, and answers 500 for the segment asked for: asked for once more.
    const answers = [500, 0, 500, 503, 200], s = await segmentAsked(() => answers.shift());
    await wait(10000);
    check('hls: a segment refused as the server stops is waited for', s.heard.join() === 'loaded' && s.asked.length === 5 && appliedCount(s.w, 'server-wait') === 1, s.heard.join() + ' ' + s.asked.length);
});
test('server-wait', async check => {
    // Failures that aren't the server's being away, other servers' addresses, a stream that hasn't started (its play is
    // still Jellyfin's to refuse) and other players' are Jellyfin's.
    for (const [name, code, tries, opts] of [
        ['a conversion that failed', 500, 2], ['a segment that is gone', 404, 2],
        ['another server', 503, 1, { url: 'http://elsewhere/hls/1.ts' }],
        ['a stream still loading', 503, 1, { before: t => { t.video.streamInfo.started = false; } }],
        ['an hls.js that isn\'t the player\'s', 503, 1, { before: t => { t.video._hlsPlayer = { config: {}, destroy() {} }; } }]
    ]) {
        const s = await segmentAsked(() => code, opts);
        await wait(5000);
        check('hls: ' + name + ': Jellyfin hears of it', s.heard.join() === 'error ' + code && s.asked.length === tries && !appliedCount(s.w, 'server-wait'), s.heard.join() + ' ' + s.asked.length);
    }
});
test('server-wait', async check => {
    // A loader someone else gave hls.js for its segments stays.
    const hls = hlsWith(() => 200), theirs = function () {};
    hls.Hls.DefaultConfig.fLoader = theirs;
    const { w } = await setup(['server-wait']);
    w.Hls = hls.Hls;
    check('hls: another loader for segments is left alone', hls.Hls.DefaultConfig.fLoader === theirs && !w.__webClientFixes.failed.length);
});

// jellyfin-web 12.4's playback (jellyfinPlayback) with a song, or opts.film a film, at 1:00 of its three minutes, and what
// the server answers for its address: a status, 0 for a refusal, or 'silence'. opts.from: the film's resume point, in seconds.
async function playing(answers, opts = {}) {
    const asked = [];
    const t = await jellyfinPlayback(opts.fixes || ['server-wait'], {
        players: opts.players,
        before: win => {
            win.fetch = (url, init = {}) => {
                asked.push(Object.assign({ url }, init));
                const status = answers.length > 1 ? answers.shift() : answers[0];
                if (status === 'silence') { return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('AbortError')))); }
                return status ? Promise.resolve({ status, ok: status < 400 }) : Promise.reject(new TypeError('Failed to fetch'));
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
    return Object.assign(t, { el, asked, reloads: () => t.media.loads.length - loads, heard: () => t.pm.errors.map(e => e.type).join() });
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
    // The server goes away again before the stream has loaded again: the browser says 4, not 2, and pauses it (the user's
    // to play again: its pause looks like theirs).
    const t = await playing([503, 200, 503, 503, 200]);
    t.pm.setPlaybackRate(1.5, t.audio);
    t.media.fails = { [t.el.src]: 4 };
    t.media.fail(t.el, 2);
    await until(() => t.reloads() === 1);
    await wait(1000);
    t.media.fails = {};
    const waiting = !t.heard();
    await wait(10000);
    check('element: the server gone again as the stream loads again: waited for once more, and left paused at its place', waiting && !t.heard() && t.reloads() === 2 && t.el.paused && t.el.currentTime === 60 && t.el.playbackRate === 1.5, [waiting, t.heard(), t.reloads(), t.el.paused, t.el.currentTime, t.el.playbackRate].join());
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
test('server-wait', async check => {
    const t = await playing([503, 200], { fixes: ['wake-audio'] }), s = await segmentAsked(() => 503, { fixes: ['wake-audio'] });
    t.media.fail(t.el, 2);
    await wait(2500);
    check('off: both failures are Jellyfin\'s', s.heard.join() === 'error 503' && t.pm.errors.length === 1 && !t.asked.length, s.heard.join() + ' ' + t.heard());
});
