// ================================================================== server-wait
'use strict';
const { appliedCount, appliedDetails, filmItem, jellyfinPlayback, setup, songItem, test, wait } = require('../shared');

// hls.js's segment loader as 1.6.16 has it (src/loader/xhr-loader.ts), its requests answered by answer(url): a status.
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
    const Hls = { DefaultConfig: { loader: XhrLoader, fLoader: undefined } };
    // A segment asked for as the fragment loader does; what jellyfin-web would hear of it.
    const segment = url => {
        const heard = [], config = Hls.DefaultConfig;
        const loader = new (config.fLoader || config.loader)(config);
        loader.load({ url }, { loadPolicy: { maxLoadTimeMs: 120000, errorRetry: null, timeoutRetry: null } }, { onSuccess: () => heard.push('loaded'), onError: e => heard.push('error ' + e.code) });
        return { heard, loader };
    };
    return { Hls, asked, segment };
}
const SEGMENT = 'http://srv/videos/f1/hls1/main/12.mp4?api_key=k';
async function segmentAsked(answer, url = SEGMENT, fixes = ['server-wait']) {
    const hls = hlsWith(answer), { w } = await setup(fixes);
    w.Hls = hls.Hls;
    return Object.assign(hls.segment(url), { w, asked: hls.asked });
}

test('server-wait', async check => {
    // A restart as a segment is asked for: no answer, then 503, then the segment, with no error on the way.
    const answers = [0, 0, 503, 200], s = await segmentAsked(() => answers.shift());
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
    // Failures that aren't the server's being away, and other servers' addresses, are Jellyfin's.
    for (const [name, url, code] of [['a conversion that failed', SEGMENT, 500], ['a segment that is gone', SEGMENT, 404], ['another server', 'http://elsewhere/hls/1.ts', 503]]) {
        const s = await segmentAsked(() => code, url);
        await wait(5000);
        check('hls: ' + name + ': Jellyfin hears of it', s.heard.join() === 'error ' + code && s.asked.length === 1 && !appliedCount(s.w, 'server-wait'), s.heard.join());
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
// the server answers for its address: a status, or 0 for none. t.calls: how it was loaded again.
async function playing(answers, opts = {}) {
    const asked = [];
    const t = await jellyfinPlayback(opts.fixes || ['server-wait'], {
        players: opts.players,
        before: win => {
            win.fetch = (url, init = {}) => {
                asked.push((init.method || 'GET') + ' ' + url);
                const status = answers.length > 1 ? answers.shift() : answers[0];
                return status ? Promise.resolve({ status, ok: status < 400 }) : Promise.reject(new TypeError('Failed to fetch'));
            };
        }
    });
    t.pm.play({ items: [opts.film ? filmItem('film1') : songItem('song1'), songItem('song2')] });
    await t.started(0);
    const el = t.lastElement();
    if (opts.src) { el.src = opts.src; await wait(0); }
    t.media.advance(el, 60);
    const loads = t.media.loads.length;
    return Object.assign(t, { el, asked, reloads: () => t.media.loads.length - loads, heard: () => t.pm.errors.map(e => e.type).join() });
}
test('server-wait', async check => {
    const t = await playing([0, 503, 503, 200]), url = t.el.src;
    t.media.fail(t.el, 2);
    await wait(3000);
    check('element: waits, jellyfin-web hearing no error', !t.heard() && !t.reloads(), t.heard() + ' ' + t.reloads());
    await wait(10000);
    check('element: then plays on from its place, the same stream', !t.heard() && t.reloads() === 1 && t.el.src === url && !t.el.paused && t.el.currentTime === 60 && t.starts() === 1, [t.heard(), t.reloads(), t.el.paused, t.el.currentTime, t.starts()].join());
    check('element: the stream asked for by HEAD, and no more once the server is back', t.asked.length === 4 && t.asked.every(a => a === 'HEAD ' + url), t.asked.join());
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
    // Handed on to Jellyfin, once.
    const none = t => t.media.setSeekable(t.el, []);
    for (const [name, answers, opts, before, code] of [
        ['the server is there: another failure', [200]],
        ['the stream is gone once the server is back', [503, 404]],
        ['a stream with no places to go to', [503, 200], {}, none],
        ['HLS the browser plays itself', [503, 200], { src: 'http://srv/videos/f1/master.m3u8?api_key=k' }],
        ['a file that can\'t be decoded', [503], {}, null, 3],
        ['another address', [503], { src: 'http://elsewhere/a.mp3' }],
        ['a stream still loading', [503], {}, t => { t.audio.streamInfo.started = false; }],
        ['another plugin\'s player', [503], { players: p => [p.another('otherplayer')] }]
    ]) {
        const t = await playing(answers, opts);
        if (before) { before(t); }
        t.media.fail(t.el, code || 2);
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
    const t = await playing([503, 200], { fixes: ['wake-audio'] }), s = await segmentAsked(() => 503, SEGMENT, ['wake-audio']);
    t.media.fail(t.el, 2);
    await wait(2500);
    check('off: both failures are Jellyfin\'s', s.heard.join() === 'error 503' && t.pm.errors.length === 1 && !t.asked.length, s.heard.join() + ' ' + t.heard());
});
