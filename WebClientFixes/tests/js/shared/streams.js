// ================================================================ fixture: a film or song changing its stream
'use strict';
const { elementTurns, settle, turns, until } = require('./run');
const { DIRECT_PLAY, filmItem, jellyfinPlayback, songItem } = require('./playback');

// jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback) with a film the server transcodes, at 8:26.
// playbackManager reads the position as floor(10000 * player.currentTime()) + the stream's transcoding offset. A
// change of quality, audio track or burned-in subtitles asks the server (reload(): its answer), then hands the
// player the item's new stream (setSrcIntoPlayer: resetSubtitleOffset false), and the video element, back at 0,
// loads it until plays(). Over HLS a stream's offset is 0, so a change during the reload reads 0:00; opts.http: a
// transcode that isn't HLS, whose offset is where it starts (opts.start, in ticks), so that Jellyfin's own reading
// is right once the element is back at 0. Tracks: audio 1 and 2, subtitles 3 (text, beside the stream: no reload)
// and 4 (burned in). opts.other: the film plays in another plugin's player, with a video element of its own;
// opts.id: Jellyfin's video player under another id; opts.parts(player): the video player's parts changed;
// opts.speed: the speed the user picked, kept for the session and set as the film starts (the video page does that
// on playbackstart); opts.before(window): as setup's. reads(): the position of each change of stream, in order;
// sets: the speeds the player's setPlaybackRate was given since the start.
const AT_826 = 5060000000;
const TRACKS = [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true }, { Type: 'Audio', Index: 2, Codec: 'aac' },
    { Type: 'Subtitle', Index: 3, Codec: 'srt', DeliveryMethod: 'External', IsExternal: true }, { Type: 'Subtitle', Index: 4, Codec: 'pgssub', DeliveryMethod: 'Encode' }];
const transcoded = id => Object.assign(filmItem(id), { Container: 'mkv', MediaStreams: TRACKS, DefaultAudioStreamIndex: 1 });
const HTTP_TS = { DirectPlayProfiles: [], TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'http', VideoCodec: 'h264', AudioCodec: 'aac' }] };

async function streamChanges(fixes, opts = {}) {
    const t = await jellyfinPlayback(fixes, {
        pm: { hold: ['changeInfo', 'stopEncoding'] }, registered: !!opts.loading, profile: opts.http ? HTTP_TS : null, hls: opts.hls, tv: opts.tv, head: opts.song && opts.hls ? () => Promise.resolve('application/x-mpegurl') : undefined,
        updateVideoUrl: opts.updateVideoUrl,
        before: win => {
            if (opts.speed) { win.sessionStorage.setItem('playbackRateSpeed', opts.speed); }
            if (opts.before) { opts.before(win); }
        },
        players: p => {
            const used = opts.other ? p.another('otherplayer', 'video') : opts.song ? p.audio : p.video;
            if (opts.id) { used.id = opts.id; }
            if (opts.parts) { opts.parts(used); }
            return opts.other || opts.id ? [used] : [p.audio, p.video];
        }
    });
    let loads = !opts.loading; // whether a stream loads at once
    t.media.defaultDuration = undefined;
    t.media.durations = () => (loads ? 600 : undefined);
    if (opts.http) { t.media.seekables = () => []; } // a progressive transcode: no seeking in the element
    const kind = opts.song ? 'audio' : 'video', first = opts.song ? songItem('song1') : transcoded('film1');
    const player = t.pm.getPlayers().find(p => p.canPlayMediaType(opts.song ? 'Audio' : 'Video')), start = opts.start || 0, ownPlay = player.play, sets = [];
    t.pm.play({ items: [first], startPositionTicks: start });
    if (opts.loading) { // its first stream still loading
        await until(() => t.doc.querySelector(kind));
        await settle();
    } else {
        await t.started(0);
    }
    loads = false;
    const video = t.doc.querySelector(kind);
    if (opts.other) { video.className = 'otherPlayerVideo'; }
    if (!opts.loading) { t.media.advance(video, (AT_826 - start) / 10000000 - video.currentTime); }
    if (opts.speed) { video.playbackRate = Number(opts.speed); }
    const setRate = player.setPlaybackRate;
    player.setPlaybackRate = function (v) { sets.push(Number(v)); return setRate.apply(this, arguments); };
    // change(fn): a change made, as far as playbackManager's question to the server; reload(): the server answers
    // the oldest one, and the player has its stream, the element back at 0 and loading; plays(): the element plays
    // (false: it fails, and playbackManager asks the server for its retry).
    // Each as far as it goes with no timer (playbackManager's two waits are held, and answered here), but for the
    // element's own events, a timer's turn after: little time passes, whatever the clock does (VCLOCK_ switches).
    const change = async fn => { fn(); await turns(); };
    const reload = t.answerChange;
    const plays = async (ok = true) => {
        const el = t.doc.querySelector(kind);
        if (ok) { t.media.metadata(el, 600); } else { t.media.fail(el, 4); } // 4: the source refused, so the play rejects
        await elementTurns();
    };
    // hls.js gives up on the stream, as at a 500 for one of its pieces: the element is emptied, back at 0 a turn later
    const givesUp = () => change(() => {
        t.Hls.instances[t.Hls.instances.length - 1].fail({ type: 'networkError', fatal: true, response: { code: 500 } });
        video.dispatchEvent(new t.w.Event('timeupdate'));
    });
    const ownTime = () => Object.getPrototypeOf(player).currentTime.call(player);
    const position = () => t.pm.getPlayerState(player).PlayState.PositionTicks;
    return Object.assign(t, { player, elem: video, ownPlay, sets, change, reload, plays, givesUp, ownTime, position, reads: () => t.pm.changes.map(c => c.ticks) });
}

const bitrate = t => t.change(() => t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }));
const audioTrack = t => t.change(() => t.pm.setAudioStreamIndex(2));

// On jellyfin-web's video player and playbackManager's changes of stream (streamChanges), the film playing at 1.5x, the
// user's speed (opts.speed: another, or null: none ever picked). A reload gives the element a new source, which sets
// its speed back to 1. changes(): a change of quality, answered by the server (the element loading its stream);
// reloads(): that, and the element plays; handed(): the player's play called as setSrcIntoPlayer calls it, with the
// item's stream for a reload, answering { answer, inner: what Jellyfin's own play answered }.
async function speedChanges(fixes, opts = {}) {
    const answers = [];
    const t = await streamChanges(fixes, Object.assign({}, opts, { speed: opts.speed === undefined ? '1.5' : opts.speed, parts: player => {
        if (opts.parts) { opts.parts(player); }
        const play = player.play;
        player.play = function () { const answer = play.apply(this, arguments); answers.push(answer); return answer; };
    } }));
    const rate = () => t.doc.querySelector('video').playbackRate;
    const changes = async () => { await bitrate(t); await t.reload(); };
    const reloads = async () => { await changes(); await t.plays(); };
    // As setSrcIntoPlayer hands a reload over: the stream is the player's before its play (playbackmanager.js v12.4 1806).
    const handed = () => {
        t.player.streamInfo = Object.assign({}, t.player.streamInfo, { resetSubtitleOffset: false });
        const answer = t.player.play(t.player.streamInfo);
        return { answer, inner: answers[answers.length - 1] };
    };
    return Object.assign(t, { rate, changes, reloads, handed });
}

// jellyfin-web 12.4's playbackManager and players (streamChanges, above) through a stop during a change of stream.
// change(): a change of quality (or change(fn): another), as far as playbackManager's question to the server;
// info(): the server's answer, on which changeStreamToUrl sets the player's isChangingStream and, with a stream
// playing, waits for apiClient.stopActiveEncodings; encodings(): that answered, and setSrcIntoPlayer hands the new
// stream to the player's play; plays(): every source still loading plays (with hls.js, its playlist parsed first);
// fails(): refused instead. stop(): playbackManager.stop(player). next(): another item of the same kind picked;
// elsewhere(): a song, for the audio player.
// opts.song: a song on the audio player (which fades out for a stop, but on a TV, opts.tv) instead of the film
// (with opts.hls, a converted song); opts.other: the film on
// another plugin's player; opts.hls: a browser playing HLS through hls.js, a playlist's answer waiting for plays();
// opts.unannounced: the film's first stream still loading; opts.start, opts.speed, opts.http, opts.parts(player): as
// streamChanges'. opts.early: the stop comes as the player's play has just been handed the stream, before the element
// has its source (encodings() only arms it, stop() does both): the load carries on, on the element the stop took
// out of the page (htmlVideoPlayer/plugin.js v12.4 lines 516-520, 654-663).
// opts.wait: the change's play, and each later one, waits between having its element and giving it a source, as for
// Live TV on iOS and macOS (updateVideoUrl, plugin.js v12.4 lines 475-496, 519), until go(0) for the change's,
// go(1) for the next item's; go(0, 1) lets both go at once.
// opts.handles: a Jellyfin whose onPlaybackStopped doesn't return while the flag is set, and which drops a change
// stopped before its play (encodings() then answers nothing).
// stops(): playbackManager's playbackstop events; stopped(): where each stop was reported, in ticks; answered(): the
// reloads Jellyfin's handler took as started (it then reports progress); loaded(): the streams handed to the
// player's own play since the harness began; playing(): an element in the page plays; left(): elements taken out
// of the page that play; destroyed(): calls of the player's destroy.
async function streamStops(fixes, opts = {}) {
    const handed = [];
    let destroyed = 0, win = null, stops = 0, early = false, set = false, waits = null;
    const t = await streamChanges(fixes, {
        updateVideoUrl: () => (waits ? new Promise(go => { waits.push(go); }) : Promise.resolve()),
        hls: opts.hls, http: opts.http, start: opts.start, tv: opts.tv, speed: opts.speed, other: opts.other, song: opts.song, loading: opts.unannounced,
        before: w => { win = w; },
        parts: player => {
            const play = player.play, destroy = player.destroy;
            player.play = function (streamInfo) { handed.push(streamInfo); return play.apply(this, arguments); };
            player.destroy = function () { destroyed++; return destroy.apply(this, arguments); };
            // before playbackManager's own listener: the flag out of its way, and back once it has stopped (below)
            if (opts.handles) { win.Events.on(player, 'stopped', () => { set = player.isChangingStream; player.isChangingStream = false; }); }
            if (opts.parts) { opts.parts(player); }
        }
    });
    const ev = t.w.Events, pm = t.pm, player = t.player, change = t.change;
    ev.on(pm, 'playbackstop', () => { stops++; });
    if (opts.handles) { ev.on(player, 'stopped', () => { player.isChangingStream = set; }); }
    if (t.Hls) { t.Hls.hold = true; }
    if (opts.wait) { waits = []; }
    const first = handed.length, reported = pm.reports.length, given = pm.streamInfos.length;
    const since = kind => pm.reports.slice(reported).filter(r => r.kind === kind).map(r => r.PositionTicks);
    const step = change;
    const made = t.elements, loading = t.loading;
    return Object.assign(t, {
        ev, handed,
        // opts.hls: the hls.js instances made so far, and those of them not destroyed
        hlsMade: () => t.Hls.instances.length, hlsLoading: () => t.Hls.instances.filter(h => !h.destroyed).length,
        next: async () => {
            const before = handed.length;
            pm.play({ items: [opts.song ? songItem('song2') : transcoded('film2')] });
            await until(() => handed.length > before, 30000);
            await turns();
        },
        elsewhere: async () => {
            const before = pm.streamInfos.length;
            pm.play({ items: [songItem('song1')] });
            await until(() => pm.streamInfos.length > before, 30000);
            await turns();
        },
        go: async (...which) => { which.forEach(n => waits[n]()); await elementTurns(); },
        change: fn => change(fn || (() => pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }))),
        info: () => step(() => pm.release('changeInfo')),
        encodings: () => step(() => {
            if (opts.early) { early = true; } else if (!opts.handles || pm._currentPlayer === player) { pm.release('stopEncoding'); }
        }),
        plays: async () => {
            t.manifests();
            loading().forEach(v => t.media.metadata(v, 600));
            await elementTurns();
        },
        stop: () => step(() => {
            if (!early) { pm.stop(player); return; }
            early = false;
            t.atPlay = () => t.w.queueMicrotask(() => { pm.stop(player); });
            pm.release('stopEncoding');
        }),
        stops: () => stops, stopped: () => since('stopped'), progress: () => since('progress'), errors: () => pm.errors.length,
        queue: () => pm._playQueueManager.getPlaylist().length, destroyed: () => destroyed,
        // over the streams playbackManager gave the player (above the fixes' wrappers of its play: one a fix withholds counts)
        answered: () => pm.streamInfos.slice(given).filter(streamInfo => streamInfo.resetSubtitleOffset === false && streamInfo.started).length,
        fails: async () => { loading().forEach(v => t.media.fail(v, 4)); await elementTurns(); },
        playing: () => made().some(v => v.isConnected && !v.paused && v.readyState > 0),
        left: () => made().filter(v => !v.isConnected && !v.paused && v.readyState > 0).length,
        videos: () => t.doc.querySelectorAll('video').length,
        loaded: () => handed.length - first
    });
}

// a browser that plays the film as it is, but only with its first audio track: the other is the server's to transcode
const EITHER = { DirectPlayProfiles: DIRECT_PLAY.DirectPlayProfiles, TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac' }],
    CodecProfiles: [{ Type: 'VideoAudio', Conditions: [{ Condition: 'Equals', Property: 'IsSecondaryAudio', Value: 'false' }] }] };
const twoTracks = id => Object.assign(filmItem(id), { MediaStreams: TRACKS, DefaultAudioStreamIndex: 1 });

module.exports = {
    AT_826, transcoded, streamChanges, bitrate, audioTrack, speedChanges, streamStops, EITHER, twoTracks
};
