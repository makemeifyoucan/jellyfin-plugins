// ================================================================== server-wait
'use strict';
const { appliedCount, appliedDetails, filmItem, jellyfinPlayback, setup, SCRIPT_FIXES, shiftClock, songItem, test, THEME_PLAY, transcoded, until, viewEvent, wait } = require('../shared');

// The server's answer to a fetch: a status, 0 for a failure, or 'silence' for none at all.
const fetched = status => (status === 'silence' ? new Promise(() => {}) : status ? Promise.resolve({ status, ok: status < 400 }) : Promise.reject(new TypeError('Failed to fetch')));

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
// does. heard: what jellyfin-web would hear of it. opts.before(t): just before. opts.playlist: a playlist's request
// instead, of that type (its loader's context, loader/playlist-loader.ts), 'level' or 'manifest'.
async function segmentAsked(answer, opts = {}) {
    const hls = hlsWith(answer), t = await playing([200], { film: true, fixes: opts.fixes }), heard = [];
    t.w.Hls = hls.Hls;
    const config = Object.assign({}, hls.Hls.DefaultConfig), loader = new ((opts.playlist ? config.pLoader : config.fLoader) || config.loader)(config);
    t.video._hlsPlayer = { config, destroy() {} };
    if (opts.before) { opts.before(t); }
    loader.load(Object.assign({ url: opts.url || SEGMENT }, opts.playlist ? { type: opts.playlist } : {}), { loadPolicy: { maxLoadTimeMs: 120000, errorRetry: null, timeoutRetry: null } }, { onSuccess: () => heard.push('loaded'), onError: e => heard.push('error ' + e.code) });
    return { t, w: t.w, heard, loader, asked: hls.asked };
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
                const status = answers.length > 1 ? answers.shift() : answers[0];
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

// ---------------------------------------------------------------- playlists, and what the server refuses for good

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
    const t = await refused({ live: true });
    check('live: the retry asks for no old stream, and may take the picture as it is', t.stream.liveStreamId === null && !/TranscodeReasons|StreamCopy/.test(t.stream.url) && t.pm.errors.length === 1 && t.pm.errors[0].retried, t.stream.url + ' ' + JSON.stringify(t.pm.errors));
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
// ask, so a player's getDeviceProfile, which the play waits for as well, does. asked: the ids asked for since the first
// item; starts: the items started; notes, spinner (shown or not); said(): Jellyfin's error messages.
async function queue(items, opts = {}) {
    const server = { status: 200 }, asked = [], starts = [], notes = [], spinner = { on: false, show() { this.on = true; }, hide() { this.on = false; } };
    const t = await jellyfinPlayback(opts.fixes || ['server-wait'], {
        players: opts.players, app: opts.app,
        pm: Object.assign({ loading: spinner }, opts.pm),
        before: win => {
            win.Loading = spinner;
            win.Dashboard = { alert: text => notes.push(text) };
            win.fetch = url => {
                asked.push(/Items\/([^/?]+)$/.exec(url)[1]);
                if (server.fetch) { return server.fetch(); }
                return fetched(server.status);
            };
        }
    });
    t.pm.getPlayers().forEach(player => {
        const profile = player.getDeviceProfile;
        player.getDeviceProfile = function (item, options) {
            return options ? profile.apply(this, arguments) : t.w.fetch('http://srv/Users/u1/Items/' + item.Id).then(r => (r.status < 400 ? profile.apply(this, arguments) : Promise.reject(r)));
        };
    });
    t.w.Events.on(t.pm, 'playbackstart', (e, player, state) => starts.push(state.NowPlayingItem.Id));
    t.pm.play({ items });
    await until(() => starts.length);
    await wait(10);
    asked.length = 0;
    return Object.assign(t, {
        server, asked, starts, notes, spinner,
        said: () => t.pm.messages.join(),
        next: () => t.pm.nextTrack(t.pm.getCurrentPlayer()),
        previous: () => t.pm.previousTrack(t.pm.getCurrentPlayer()),
        first: () => t.pm.setCurrentPlaylistItem(t.pm._playQueueManager.getPlaylist()[0].PlaylistItemId, t.pm.getCurrentPlayer()),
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
// The same, its server away, and Next pressed: waiting for ms.
async function waiting(items, opts = {}, ms = 5000) {
    const t = await queue(items, opts);
    t.server.status = opts.status == null ? 0 : opts.status;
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
        ['another entry of the queue', songs(), t => t.first()]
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
    const played = await Promise.resolve(theme.pm.play(Object.assign({ items: [songItem('theme')] }, THEME_PLAY))).then(() => true, () => false);
    await wait(3000);
    check('next: a theme song on a page opened as the server is back: not played, and jellyfin-web told so; the queue goes on', !played && theme.starts.join() === 'song1,song2' && !theme.said(), theme.detail());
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
    await wait(4000);
    check('next: a request without an answer: said after ten seconds, and asked again', early && t.asked.length === 2 && t.notes.length === 1 && !t.said(), t.detail());
    await t.back(12500);
    check('next: it plays once the server is back', t.starts.join() === 'song1,song2' && !t.said(), t.detail());
    // A slow server's answer still counts, however late.
    const slow = await queue(songs()), answers = [];
    slow.server.fetch = () => new Promise(resolve => answers.push(() => resolve({ status: 200, ok: true })));
    slow.next();
    await wait(16000);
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
        ['Previous', t => t.previous(), 'song3'],
        ['an entry picked', t => t.first(), 'song3'],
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
        check('Next while ' + name + ' waits: the entry after the one played', t.starts.join() === 'song1,song2,' + expected && !t.said(), t.detail());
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
    t.next();
    await wait(3000);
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
    t.pm.setCurrentPlaylistItem(t.pm._playQueueManager.getPlaylist()[1].PlaylistItemId, t.pm.getCurrentPlayer());
    await wait(5000);
    t.pm.queueNext({ items: [songItem('sooner')] });
    await t.back(5000);
    check('queue: an entry tapped, another then put before it: the one tapped plays', t.starts.join() === 'song1,song2', t.detail());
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
test('server-wait', async check => {
    const t = await playing([503, 200], { fixes: ['wake-audio'] }), s = await segmentAsked(() => 503, { fixes: ['wake-audio'] });
    t.media.fail(t.el, 2);
    await wait(2500);
    check('off: both failures are Jellyfin\'s', s.heard.join() === 'error 503' && t.pm.errors.length === 1 && !t.asked.length, s.heard.join() + ' ' + t.heard());
    const next = await waiting(songs(), { fixes: ['wake-audio'] }, 100);
    check('off: so is the next item\'s', next.said() === 'ErrorDefault' && next.asked.length === 1, next.detail());
});
