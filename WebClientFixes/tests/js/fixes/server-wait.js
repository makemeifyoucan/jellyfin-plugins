// ================================================================== server-wait
'use strict';
const { appliedCount, currentPm, htmlAudioPlayer, htmlVideoPlayer, jellyfinEvents, otherPlayer, setup, test, wait, until } = require('../shared');

// hls.js's segment loader as 1.6.16 has it (src/loader/xhr-loader.ts and utils/error-helper.ts), its requests answered by
// answer(url): a status. Its fragment loader hands it a policy with the retries taken out (loader/fragment-loader.ts).
function hlsWith(answer) {
    const asked = [];
    class XhrLoader {
        constructor(config) { this.config = config; this.stats = { retry: 0, aborted: false }; }
        load(context, options, callbacks) { Object.assign(this, { context, options, callbacks }); this.loadInternal(); }
        loadInternal() {
            asked.push(this.context.url);
            this.request = setTimeout(() => {
                const code = answer(this.context.url);
                if (code >= 200 && code < 300) { this.callbacks.onSuccess({ code }); return; }
                const policy = this.options.loadPolicy.errorRetry, retry = code === 0 || (code < 400 || code > 499);
                if (policy && (policy.shouldRetry ? policy.shouldRetry(policy, this.stats.retry, false, { code }, this.stats.retry < policy.maxNumRetry && retry) : this.stats.retry < policy.maxNumRetry && retry)) {
                    const delay = Math.min((policy.backoff === 'linear' ? 1 : 2 ** this.stats.retry) * policy.retryDelayMs, policy.maxRetryDelayMs);
                    this.stats.retry++;
                    this.request = setTimeout(() => this.loadInternal(), delay);
                } else { this.callbacks.onError({ code }); }
            }, 1);
        }
        abort() { clearTimeout(this.request); this.stats.aborted = true; }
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

test('server-wait', async check => {
    // A restart as a segment is asked for: no answer, then 503, then the segment, with no error on the way.
    const answers = [0, 0, 503, 200], hls = hlsWith(() => answers.shift());
    const { w } = await setup(['server-wait']);
    w.Hls = hls.Hls;
    const s = hls.segment(SEGMENT);
    await wait(10000);
    check('hls: the segment waits for the server, jellyfin-web hearing no error', s.heard.join() === 'loaded' && hls.asked.length === 4, s.heard.join() + ' ' + hls.asked.length);
    check('hls: counted once', appliedCount(w, 'server-wait') === 1, appliedCount(w, 'server-wait'));
});
test('server-wait', async check => {
    // A long restart: asked every two seconds, until Stop ends hls.js.
    const hls = hlsWith(() => 503);
    const { w } = await setup(['server-wait']);
    w.Hls = hls.Hls;
    const s = hls.segment(SEGMENT);
    await wait(600500);
    const asked = hls.asked.length;
    s.loader.destroy();
    await wait(10000);
    check('hls: still waiting after ten minutes, asking every two seconds', !s.heard.length && asked > 290 && asked < 310, s.heard.join() + ' ' + asked);
    check('hls: a Stop ends the wait', hls.asked.length === asked, hls.asked.length - asked);
});
test('server-wait', async check => {
    // Failures that aren't the server's being away, and other servers' addresses, are Jellyfin's.
    for (const [name, url, code] of [['a conversion that failed', SEGMENT, 500], ['a segment that is gone', SEGMENT, 404], ['another server', 'http://elsewhere/hls/1.ts', 503]]) {
        const { w } = await setup(['server-wait']);
        const hls = hlsWith(() => code);
        w.Hls = hls.Hls;
        const s = hls.segment(url);
        await wait(5000);
        check('hls: ' + name + ': Jellyfin hears of it', s.heard.join() === 'error ' + code && hls.asked.length === 1 && !appliedCount(w, 'server-wait'), s.heard.join());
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

const SONG = 'http://srv/Audio/s1/universal?api_key=k';
// jellyfin-web's audio or video player with a stream started, its element at a place in it with the player's error listener
// on it, and what the server answers: a status, or 0 for none.
async function playing(answers, opts = {}) {
    const asked = [], heard = [], calls = [], video = opts.kind === 'video';
    const player = Object.assign(opts.player || (video ? htmlVideoPlayer() : htmlAudioPlayer()), { streamInfo: { started: true } }, opts.data);
    const pm = currentPm(player, { play() {} });
    const { w } = await setup(opts.fixes || ['server-wait'], {
        events: jellyfinEvents(),
        before(win) {
            win.fetch = (url, init = {}) => {
                asked.push((init.method || 'GET') + ' ' + url);
                const status = answers.length > 1 ? answers.shift() : answers[0];
                return status ? Promise.resolve({ status, ok: status < 400 }) : Promise.reject(new TypeError('Failed to fetch'));
            };
        }
    });
    w.Events.on(pm, 'playbackstart', () => {}); // jellyfin-web subscribing to its events
    const el = w.document.createElement(video ? 'video' : 'audio');
    el.className = video ? 'htmlvideoplayer' : 'mediaPlayerAudio hide';
    el.src = opts.src || SONG;
    const state = { error: null, currentTime: 421, paused: !!opts.paused, end: opts.end === undefined ? 600 : opts.end };
    Object.defineProperty(el, 'error', { get: () => state.error });
    Object.defineProperty(el, 'paused', { get: () => state.paused });
    Object.defineProperty(el, 'currentTime', { get: () => state.currentTime, set: v => { state.currentTime = v; calls.push('at ' + v); } });
    Object.defineProperty(el, 'seekable', { get: () => (state.end ? { length: 1, end: () => state.end } : { length: 0 }) });
    el.load = () => { calls.push('load'); state.error = null; state.currentTime = 0; state.paused = true; };
    el.play = () => { calls.push('play'); state.paused = false; return Promise.resolve(); };
    el.addEventListener('error', () => heard.push('error ' + state.error.code));
    const box = w.document.body.appendChild(w.document.createElement('div'));
    box.className = 'videoPlayerContainer';
    box.appendChild(el);
    const fail = code => { state.error = { code }; el.dispatchEvent(new w.Event('error')); };
    return { w, pm, player, el, state, asked, heard, calls, fail };
}
test('server-wait', async check => {
    const t = await playing([0, 503, 503, 200]);
    t.fail(2);
    await wait(3000);
    const waiting = !t.heard.length && !t.calls.length;
    await wait(10000);
    check('element: waits, then goes on from its place, jellyfin-web hearing no error', waiting && !t.heard.length && t.calls.join() === 'load,at 421,play', waiting + ' ' + t.heard.join() + ' ' + t.calls.join());
    check('element: the stream asked for by HEAD, and no more once the server is back', t.asked.length === 4 && t.asked.every(a => a === 'HEAD ' + SONG), t.asked.join());
    check('element: counted', appliedCount(t.w, 'server-wait') === 1 && /7:01/.test(t.w.__webClientFixes.log[0].detail), JSON.stringify(t.w.__webClientFixes.log));
});
test('server-wait', async check => {
    const t = await playing([503, 200], { kind: 'video' });
    t.fail(2);
    await wait(500);
    t.state.paused = true;
    await wait(5000);
    check('element: a film paused meanwhile stays paused, at its place', t.calls.join() === 'load,at 421' && t.el.autoplay === false, t.calls.join());
});
test('server-wait', async check => {
    // Handed on to Jellyfin: once, as the element's own event.
    for (const [name, answers, opts, code] of [
        ['the server is there: another failure', [200], {}, 2],
        ['the stream is gone once the server is back', [503, 404], {}, 2],
        ['a stream with no places to go to', [503, 200], { end: 0 }, 2],
        ['HLS the browser plays itself', [503, 200], { src: 'http://srv/videos/f1/master.m3u8?api_key=k' }, 2],
        ['a file that can\'t be decoded', [503], {}, 3],
        ['another address', [503], { src: 'http://elsewhere/a.mp3' }, 2],
        ['a stream still loading', [503], { data: { streamInfo: {} } }, 2],
        ['a stream that has ended', [503], { data: { streamInfo: { started: true, ended: true } } }, 2],
        ['another plugin\'s player', [503], { player: otherPlayer() }, 2]
    ]) {
        const t = await playing(answers, opts);
        t.fail(code);
        await wait(8000);
        check('element: ' + name + ': Jellyfin hears of it', t.heard.join() === 'error ' + code && !t.calls.length, t.heard.join() + ' ' + t.calls.join());
    }
});
test('server-wait', async check => {
    // Stopped, or something else played, while it waits. A stop for the next item only pauses the element, its source left
    // until that item's comes (playbackManager's stop(false)): a theme song as a film starts, too.
    for (const [name, meanwhile] of [
        ['stopped', t => { t.player.streamInfo.ended = true; }], ['stopped for the next item', t => { t.state.paused = true; t.player.streamInfo = null; }],
        ['the next item\'s stream here', t => { t.player.streamInfo = { started: true }; }], ['a stream change on its way', t => { t.player.isChangingStream = true; }],
        ['the same address loaded again', t => { t.state.error = null; }], ['another player current', t => { t.pm._currentPlayer = htmlVideoPlayer(); }]
    ]) {
        const t = await playing([503, 503, 200]);
        t.fail(2);
        await wait(1000);
        meanwhile(t);
        await wait(10000);
        check('element: ' + name + ' while it waits: left alone', !t.calls.length && !t.heard.length && t.asked.length === 1, t.calls.join() + ' ' + t.heard.join() + ' ' + t.asked.length);
    }
});
test('server-wait', async check => {
    const t = await playing([503, 200], { fixes: ['wake-audio'] }), hls = hlsWith(() => 503);
    t.w.Hls = hls.Hls;
    const s = hls.segment(SEGMENT);
    t.fail(2);
    await until(() => s.heard.length);
    check('off: both failures are Jellyfin\'s', s.heard.join() === 'error 503' && t.heard.join() === 'error 2' && !t.asked.length, s.heard.join() + ' ' + t.heard.join());
});
