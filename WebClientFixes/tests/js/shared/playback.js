// ================================================================ fixture: jellyfin-web's playback (the shared fake)
'use strict';
const {
    installFakeMedia, makeDeps, eventsOf, makePlaybackManager, makePluginManager
} = require('../../../../tools/fake-jellyfin');
const { makeHtmlAudioPlayer, makeHtmlVideoPlayer } = require('../../../../tools/fake-jellyfin-players');
const { makeHls } = require('../../../../tools/fake-hls');
const { turns, until, wait } = require('./run');
const { setup } = require('./page');

// jellyfin-web 12.4's playbackManager with Jellyfin's own audio and video players in its list, on the page's media
// elements (tools/fake-jellyfin.js and tools/fake-jellyfin-players.js say what they follow, and what they leave out),
// in place of a playbackManager written for one fix: the page's media and Web Audio are the fake's, the script meets
// playbackManager as a browser's page hands it out (Events.on: a component subscribing to it; opts.unseen: none
// does). opts.app: the Android app's page (NativeInterface), whose playbackManager the app hands out once its plugins
// have loaded (hand(): NavigationHelper, when the harness says). opts.eventsLate: window.Events set once the script has
// started, as index.jsx does. opts.tv: a TV's audio player (no fade); opts.players: the list, from { audio, video,
// another, exo } (the first two by default; another(id, kind): another plugin's player, with the body of Jellyfin's
// audio player or, kind 'video', its video player; exo: a stand-in for the Android app's ExoPlayer); opts.pm:
// options for the fake playbackManager; opts.profile: the device's profile (DIRECT_PLAY by default);
// opts.before(window), opts.hash, opts.ua: as setup's; opts.made(pm, { audio, video }): before the script meets playbackManager (a
// Jellyfin that differs: its methods wrapped under the fix's). t.atPlay: a function to run, once, as playbackManager
// next hands a player a stream (the stream set on the player, its element not yet touched). played(): the items
// handed to a player so far. Every media element lasts 180 s, as a songItem.
const songItem = id => ({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 1800000000, Container: 'mp3', AudioCodec: 'mp3' });
const filmItem = id => ({ Id: id, Name: 'Film ' + id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'mp4' });
// A new quality, as a remote control asks for it: the current player loads what it has again.
const newQuality = t => t.pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: false, maxBitrate: 1000000 });
const DIRECT_PLAY = { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }, { Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }], TranscodingProfiles: [] };
async function jellyfinPlayback(fixes, opts = {}) {
    let media = null, pm = null, jellyfinAsks = false, ended = null;
    // apiClient.getCurrentUser: the promises that wait for the user with playbackManager, at its gate, are answered first.
    // The fake's own question at an item's end goes to that gate alone, so it is asked for it below, in the same turn.
    // opts.userAsked(answer): the API client has no user of its own, so each question goes to the server, and another than
    // playbackManager asks too as an item ends, before it (still-watching does): answer() is that one's.
    const users = [];
    const s = await setup(fixes, { audio: false, hash: opts.hash, ua: opts.ua, before: win => {
        media = installFakeMedia(win);
        media.defaultDuration = 180;
        if (opts.app) { win.NativeInterface = {}; }
        if (!opts.eventsLate) { eventsOf(win); }
        if (win.ApiClient) {
            delete win.ApiClient.getCurrentUser; // its class's
            Object.setPrototypeOf(win.ApiClient, { getCurrentUser: () => new win.Promise(resolve => {
                if (opts.userAsked && !jellyfinAsks) { opts.userAsked(resolve); } else if (pm.userHeld) { users.push(resolve); } else { win.setTimeout(resolve, 0); }
            }) });
        }
        if (opts.before) { opts.before(win); }
    } });
    const w = s.w, deps = makeDeps(w, null, { profile: opts.profile || DIRECT_PLAY });
    const Hls = opts.hls ? makeHls(w) : undefined; // a browser playing HLS through hls.js
    const audio = makeHtmlAudioPlayer(w, deps, { tv: opts.tv, hls: Hls, head: opts.head }), video = makeHtmlVideoPlayer(w, deps, { hls: Hls, updateVideoUrl: opts.updateVideoUrl });
    // The Android app's video player, ExoPlayer (jellyfin-android, app/src/main/assets/native/ExoPlayerPlugin.js): first
    // for a video played full screen, with a queue of its own (getPlaylist); it triggers no event and never becomes current.
    const exo = { name: 'ExoPlayer', type: 'mediaplayer', id: 'exoplayer', priority: -1, isLocalPlayer: true, played: [],
        play(o) { this.played.push(...o.items.map(item => item.Id)); return w.Promise.resolve(); }, stop: () => w.Promise.resolve(), destroy() {},
        canPlayMediaType: mediaType => mediaType === 'Video', canPlayItem: (item, playOptions) => playOptions.fullscreen,
        getPlaylist: () => w.Promise.resolve([]), getDeviceProfile: () => w.Promise.resolve({ DirectPlayProfiles: [{ Type: 'Video' }, { Type: 'Audio' }] }) };
    const another = (id, kind) => Object.assign((kind === 'video' ? makeHtmlVideoPlayer : makeHtmlAudioPlayer)(w, deps, { hls: Hls, head: opts.head }), { id, name: 'Other Player' });
    const players = opts.players ? opts.players({ audio, video, another, exo }) : [audio, video];
    players.forEach(player => {
        const play = player.play;
        player.play = function () { const during = s.atPlay; s.atPlay = null; if (during) { during(); } return play.apply(this, arguments); };
    });
    // opts.registered: pluginManager registers the players once the fixes are there, as jellyfin-web registers a plugin
    // loaded after them; else playbackManager has them from the start.
    const pluginManager = makePluginManager(w);
    pm = makePlaybackManager(w, null, Object.assign({ players: opts.registered ? [] : players, pluginManager, errorDelay: 0 }, opts.pm));
    const { hold, unhold, release } = pm;
    pm.userHeld = !!opts.pm && (opts.pm.hold || []).indexOf('user') >= 0;
    pm.hold = name => { pm.userHeld = pm.userHeld || name === 'user'; return hold.call(pm, name); };
    pm.unhold = name => { pm.userHeld = pm.userHeld && name !== 'user'; return unhold.call(pm, name); };
    pm.release = (name, ...more) => { if (name === 'user') { users.splice(0).forEach(answer => answer()); } return release.call(pm, name, ...more); };
    deps.playbackManager = pm;
    const hand = () => { w.NavigationHelper = { playbackManager: pm }; };
    if (opts.registered) { players.forEach(player => pluginManager.register(player)); }
    if (opts.made) { opts.made(pm, { audio, video }); }
    if (!opts.unseen) {
        w.Events.on(pm, 'playerchange', () => {});
        w.Events.on(pm, 'playbackstop', (e, info) => { // after the fixes
            if (!w.ApiClient || !w.ApiClient.getCurrentUser) { return; }
            if (opts.userAsked && info.state.NextItem) { w.ApiClient.getCurrentUser(); }
            jellyfinAsks = true;
            try { // once for an end: not at the second stop, for a next item in another player
                if (info.state.NextItem && info.state !== ended) { ended = info.state; w.ApiClient.getCurrentUser(); }
            } catch (error) { /* a test's own event, or API client, that fails */ }
            jellyfinAsks = false;
        });
    }
    // stopReports(): where each stop was reported, in seconds; starts(): how many starts were reported; started(n):
    // once there are more than n.
    const stopReports = () => pm.reports.filter(r => r.kind === 'stopped').map(r => r.PositionTicks / 10000000);
    const starts = () => pm.reports.filter(r => r.kind === 'start').length;
    // startedItems(), stoppedItems(): the items of the start reports, and of the stop reports, joined.
    const reportedItems = kind => pm.reports.filter(r => r.kind === kind).map(r => r.ItemId).join();
    const startedItems = () => reportedItems('start'), stoppedItems = () => reportedItems('stopped');
    const started = async n => { await until(() => starts() > n, 30000); await wait(0); };
    const played = () => pm.streamInfos.map(streamInfo => streamInfo.item.Id); // the items handed to a player so far
    // The media elements given a source so far, in the page or taken out of it; those of them still loading; the last
    // one given a source.
    const elements = () => Array.from(new Set(media.loads.map(l => l.el)));
    const loading = () => elements().filter(el => el.getAttribute('src') && el.readyState === 0 && !el.error);
    const lastElement = () => media.loads[media.loads.length - 1].el;
    // With opts.hls: each playlist hls.js still waits for is parsed (after Hls.hold = true).
    const manifests = () => { if (Hls) { Hls.instances.filter(h => !h.destroyed).forEach(h => h.manifest()); } };
    // The server answers a change of stream held at pm.hold's changeInfo, then, where playbackManager waits for it, the
    // stopActiveEncodings held at stopEncoding: the player has the new stream, and no timer has passed.
    const answerChange = async () => {
        pm.release('changeInfo');
        await turns();
        if (pm.held('stopEncoding')) { pm.release('stopEncoding'); }
        await turns();
    };
    return Object.assign(s, {
        media, deps, pm, pluginManager, audio, video, exo, hand, Hls, stopReports, starts, startedItems, stoppedItems, started, played, elements, loading, lastElement, manifests, answerChange
    });
}

// Each stream players are handed from here on is a Live TV channel's, one the server has opened for it (its media source's
// LiveStreamId, 12.4 2221 and 2858): 'live1', 'live2'..., or 'live' for all (shared: an M3U channel's viewers). Called once
// the fixes have wrapped the players' play. A stream loaded again (changeStream) keeps the one it had as that was asked
// for (1720). Returns ends(): what ended each at the server, in order: 'report 1' (a stop report naming the first), or
// 'encoding 1' and 'close 1' (its play session's transcode, and LiveStreams/Close, each by a request that outlives the
// page). With shared, a report or a close says 0.
function liveChannels(t, players, { shared } = {}) {
    const { w, pm } = t, ends = [], state = pm.getPlayerState, fetched = w.fetch;
    const number = id => Number(id.slice(4)), change = pm.setMaxStreamingBitrate;
    let opened = 0, asked = null;
    const live = (s, id) => {
        opened++;
        s.liveStreamId = id || (shared ? 'live' : 'live' + opened);
        s.mediaSource = Object.assign({}, s.mediaSource, { LiveStreamId: s.liveStreamId });
        s.playSessionId = 'session' + opened;
    };
    players.forEach(player => {
        const play = player.play, given = Object.getOwnPropertyDescriptor(player, 'streamInfo');
        if (given && given.set) {
            Object.defineProperty(player, 'streamInfo', { configurable: true, enumerable: true, get: given.get, set(s) {
                const had = given.get.call(this);
                const id = asked ? asked.id : had && had.liveStreamId;
                if (s && s.resetSubtitleOffset === false) { if (id || shared) { live(s, id); } if (asked) { s.lastMediaInfoQuery = asked.query; } asked = null; }
                given.set.call(this, s);
            } });
        }
        player.play = function (s) {
            if (s.item && !(s.resetSubtitleOffset === false && s.liveStreamId)) { live(s); }
            return play.apply(this, arguments);
        };
    });
    pm.setMaxStreamingBitrate = function () {
        const now = pm.getCurrentPlayer();
        asked = now && now.streamInfo ? { id: now.streamInfo.liveStreamId, query: now.streamInfo.lastMediaInfoQuery } : null;
        return change.apply(this, arguments);
    };
    pm.getPlayerState = function () {
        const st = state.apply(this, arguments);
        if (st.MediaSource && st.PlayState.LiveStreamId === undefined) { st.PlayState.LiveStreamId = st.MediaSource.LiveStreamId; }
        return st;
    };
    w.Events.on(pm, 'playbackstop', (e, info) => {
        const id = info.state.PlayState && info.state.PlayState.LiveStreamId;
        if (id) { ends.push('report ' + number(id)); }
    });
    Object.assign(w.ApiClient, { deviceId: () => 'device', setRequestHeaders(headers) { headers.Authorization = 'token'; } });
    w.fetch = function (url, init) {
        const sent = /^http:\/\/srv\/(?:Videos\/ActiveEncodings\?deviceId=device&PlaySessionId=session(\d+)|LiveStreams\/Close\?liveStreamId=(live\d*))$/.exec(url);
        if (!sent) { return fetched.apply(this, arguments); }
        const right = init.keepalive === true && init.headers.Authorization === 'token' && init.method === (sent[1] ? 'DELETE' : 'POST');
        ends.push((right ? '' : 'wrong ') + (sent[1] ? 'encoding ' + sent[1] : 'close ' + number(sent[2])));
        return w.Promise.reject(new w.Error('500')); // a failed one: nothing more
    };
    return { ends: () => ends.join() };
}

module.exports = { songItem, filmItem, DIRECT_PLAY, jellyfinPlayback, liveChannels, newQuality };
