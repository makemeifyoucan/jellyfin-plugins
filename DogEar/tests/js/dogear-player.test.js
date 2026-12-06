'use strict';
// DogEar's audio player inside jellyfin-web (Web/player.js) on its own, in jsdom: a browser's media element and
// jellyfin-web's playbackManager are faked by fake-jellyfin.js.
// npm ci (once, at the repository root), then: node tests/js/dogear-player.test.js
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { installFakeMedia, makePlaybackManager, makeDeps } = require('./fake-jellyfin');

const SRC = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.DogEar/Web/player.js'), 'utf8');
const TICKS = 10000000;
const MIN = 60 * TICKS;
const S = TICKS;

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL ' + name + (detail !== undefined ? ' ' + JSON.stringify(detail) : '')); }
}
// Lets queued media events and the fake server's round trips run: each turn is one setTimeout(0).
const turns = async (n = 40) => { for (let i = 0; i < n; i++) { await new Promise(r => setTimeout(r, 0)); } };
const near = (a, b, tolerance = 10) => typeof a === 'number' && Math.abs(a - b) <= tolerance;
const last = list => list[list.length - 1];

function book(id, minutes, extra) {
    return Object.assign({ Id: id, Name: 'File ' + id, Type: 'AudioBook', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: minutes * MIN, Container: 'm4b', AudioCodec: 'aac' }, extra || {});
}
const isStatic = url => /[?&]Static=true/.test(url);
const idOf = url => (/\/Audio\/([^/]+)\//.exec(url) || [])[1];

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
function answerCanPlayType(w, types) {
    w.HTMLMediaElement.prototype.canPlayType = type => (types.includes(type) ? 'probably' : '');
}

// A jellyfin-web page with player.js registered as pluginManager does it, and playbackManager attached.
// o: items (id → item: file lengths default to RunTimeTicks; transcodes have no known length), durationOf(url, id)
// (seconds, null: unknown until media.metadata), profile, settings, features, userAgent, pm (playbackManager options),
// beforeLoad(w).
async function setup(o = {}) {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', e => errors.push(String(e && (e.stack || e.message || e))));
    const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'http://srv/web/index.html', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
    const w = dom.window;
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
    const rec = { rateChosen: [], ended: [], logs: [], ready: [], rewindAsked: [] };
    const hub = w.__dogearPlayer = {
        rateChosen: r => rec.rateChosen.push(r),
        ended: info => rec.ended.push(info),
        log: (event, data) => rec.logs.push({ event, data }),
        ready: p => rec.ready.push(p),
        // DogEar's smart rewind settings: 3 s after 5 s away, 10 s after a minute
        rewindSeconds: away => { rec.rewindAsked.push(away); return away >= 60000 ? 10 : away >= 5000 ? 3 : 0; }
    };
    let now = 1700000000000;
    w.Date.now = () => now;
    if (o.beforeLoad) {
        o.beforeLoad(w);
    }
    w.eval(SRC);
    const Player = await w.DogEarPlayer();
    const deps = makeDeps(w, null, { profile: 'profile' in o ? o.profile : browserProfile(), settings: o.settings, features: o.features });
    const player = new Player(deps);
    const pm = makePlaybackManager(w, player, Object.assign({ errorDelay: 0 }, o.pm));
    deps.playbackManager = pm;
    return {
        w, media, hub, rec, player, pm, deps, errors, Player,
        el: () => hub.element(),
        clock: ms => { now += ms; },
        audio: media.audio,
        close: () => w.close()
    };
}
const reportsOf = (t, kind, itemId) => t.pm.reports.filter(r => r.kind === kind && (!itemId || r.ItemId === itemId));
const lastProgress = t => last(reportsOf(t, 'progress'));
function done(t, name) {
    check(name + ': nothing thrown in the page', t.errors.length === 0, t.errors);
    t.close();
}

(async () => {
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
        check('registration: idle hub: item, position null; no element yet', t.hub.item() === null && t.hub.position() === null && t.hub.element() === null);
        const first = t.w.DogEarPlayer;
        t.w.eval(SRC);
        check('registration: loading the script again keeps the first', t.w.DogEarPlayer === first);
        done(t, 'registration');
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
        // A seek before the first stream plays (a slow transcode start; a skip right after pressing play): the new
        // stream's load makes the first play() reject with AbortError, which the player resolves, and jellyfin-web then
        // runs onPlaybackStarted for the first streamInfo, keeping its transcodingOffsetTicks (10:00, not 20:00).
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' }, durationOf: url => (/StartTimeTicks=6000000000&/.test(url) ? null : undefined) });
        t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.pm.seek(20 * MIN);
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 9.5);
        check('seek before the first stream plays: the element plays the new stream', el.currentSrc === t.pm.streamInfos[1].url && near(t.hub.position(), 1210 * S), t.hub.position());
        check('seek before the first stream plays: progress reports follow the new stream', near(lastProgress(t).PositionTicks, 1210 * S),
            { reported: lastProgress(t).PositionTicks / MIN, offsetKept: t.player.streamInfo.transcodingOffsetTicks / MIN });
        done(t, 'seek before playing');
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
    {
        // A transcode cut 10 minutes short: retried from there; cut short again at the same place: the end.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 1199.5);
        t.media.finish(el);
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
    // ---------------------------------------------------------------- stop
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
        const t = await setup({ items: { a1: A } });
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
        const t = await setup({ items: { a1: A } });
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
        done(t, 'rewind transcode');
    }

    // ---------------------------------------------------------------- crossOrigin
    {
        const A = book('a1', 30), R = book('r1', 30, { IsRemote: true }), C = book('c1', 30);
        const t = await setup({ items: { a1: A, r1: R, c1: C } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        check('crossOrigin: anonymous for the server\'s own files', el.getAttribute('crossorigin') === 'anonymous');
        await t.pm.play({ items: [R] });
        await turns();
        check('crossOrigin: none for a remote source', t.pm.streamInfos[1].mediaSource.IsRemote === true && el.getAttribute('crossorigin') === null);
        await t.pm.play({ items: [C] });
        await turns();
        check('crossOrigin: anonymous again after it', el.getAttribute('crossorigin') === 'anonymous');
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

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
