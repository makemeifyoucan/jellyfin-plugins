'use strict';
// tools/fake-jellyfin.js's playbackManager with a list of players (options.players), the parts beside its plays and its
// players: its queue (tools/fake-jellyfin-queue.js), the intros before a film, the tracks and the quality of a stream
// (tools/fake-jellyfin-streams.js), the plugins it asks before a play, those registered later, and the spinner. Held to
// jellyfin-web 12.4: each section plays a scenario and compares it with lines read against the cited lines of
// src/components/playback/playbackmanager.js (no name given) and playqueuemanager.js (Q).
// npm ci (once, at the repository root), then: node tools/tests/fake-jellyfin-list.test.js
// A new section: a function of its own under a "// ---- " header, added to SECTIONS at the end and to this map.
//
// Map of the sections, in order:
//   shared helpers (turns, the items, the stand-in player, the page)
//   The queue: its manager alone; a move; its repeat mode; through playbackManager; one that a test sets; a queue
//   manager that a test replaces
//   Intros before a film; none where 12.4 asks for none
//   Tracks: a start's; the server's answers; a song that asks it nothing; an audio track the player switches; one it can't; subtitles; two subtitles at once
//   Quality: a limit; Auto; a limit saved for the next play; a player that sets its own; a player's session
//   A change of stream: what it asks for; a stop on its way; no address to play
//   Plugins: interceptors by priority; one that refuses; one that gives no promise; a player
//   registered later
//   The spinner
//   the run
// First, before jsdom: the run's timers on the virtual clock (tools/virtual-clock.js), as in the suites that use the fake.
const virtualClock = require('../virtual-clock');
const { JSDOM } = require('jsdom');
const { checks } = require('../checks');
const { makePlaybackManager, makePluginManager, eventsOf, makeDeps } = require('../fake-jellyfin');
const { makePlayQueueManager } = require('../fake-jellyfin-queue');

// A passing check is progress for the clock (tools/checks.js says why).
const { check, run } = checks({ onPass: () => virtualClock.progress() });

// ---- shared helpers

// Lets the fake's server round trips and queued events run: each turn is one setTimeout(0).
const turns = async (n = 20) => { for (let i = 0; i < n; i++) { await new Promise(r => setTimeout(r, 0)); } };
const pinned = (name, got, expected) => check(name, JSON.stringify(got) === JSON.stringify(expected), got);
const thrown = fn => {
    try {
        fn();
        return 'nothing thrown';
    } catch (e) {
        return `${e.name}: ${e.message}`;
    }
};
const ids = items => items.map(i => i.Id).join();

const song = (id, more) => Object.assign({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 1800000000, Container: 'mp3', AudioCodec: 'mp3' }, more);
// A film of 8 Mbps with two audio tracks (1 the default, 2) and, with subs, subtitles beside the stream (3, 4), in it (5)
// and burnt in (6), with the flags the server always sends.
const flagged = list => list.map(s => Object.assign({ IsExternal: false, IsForced: false, IsDefault: false }, s));
const AUDIOS = flagged([{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1, IsDefault: true }, { Type: 'Audio', Codec: 'ac3', Index: 2 }]);
const SUBS = flagged([{ Type: 'Subtitle', Codec: 'subrip', Index: 3, DeliveryMethod: 'External', IsExternal: true, DeliveryUrl: '/Videos/f/f/Subtitles/3/0/Stream.vtt' },
    { Type: 'Subtitle', Codec: 'subrip', Index: 4, DeliveryMethod: 'External', IsExternal: true, Language: 'fre' },
    { Type: 'Subtitle', Codec: 'ass', Index: 5, DeliveryMethod: 'Embed' }, { Type: 'Subtitle', Codec: 'pgssub', Index: 6, DeliveryMethod: 'Encode' }]);
const ASS_BESIDE = { Type: 'Subtitle', Codec: 'ass', Index: 7, DeliveryMethod: 'External', IsExternal: true };
const film = (id, more) => Object.assign({ Id: id, Name: 'Film ' + id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000,
    Container: 'mp4', VideoCodec: 'h264', Bitrate: 8000000, MediaStreams: AUDIOS }, more);
const PROFILE = { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }, { Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac,ac3' }],
    TranscodingProfiles: [], // a browser that can't switch the element's tracks (browserDeviceProfile.js 1040-1060)
    CodecProfiles: [{ Type: 'VideoAudio', Conditions: [{ Condition: 'Equals', Property: 'IsSecondaryAudio', Value: 'false' }] }] };

// A player as playbackManager sees one, with its own state and no media element. calls: what it was told of tracks.
function standIn(window, Events, type, more) {
    const p = {
        name: type + ' player', id: type, ms: 0, src: null, calls: [], infos: [], switches: false,
        useServerPlaybackInfoForAudio: true,
        canPlayMediaType: t => t === type,
        getDeviceProfile: () => window.Promise.resolve(PROFILE),
        play(info) {
            p.src = info.url;
            p.infos.push(info);
            return window.Promise.resolve();
        },
        stop(destroyPlayer) {
            if (p.src) {
                p.src = null;
                Events.trigger(p, 'stopped');
            }
            if (destroyPlayer) {
                p.destroy();
            }
            return window.Promise.resolve();
        },
        destroy() {},
        supports: () => true,
        currentSrc: () => p.src,
        currentTime: () => p.ms, duration: () => 600000, seekable: () => true, paused: () => false,
        getVolume: () => 100, setVolume() {}, isMuted: () => false, getPlaybackRate: () => 1,
        canSetAudioStreamIndex: () => p.switches,
        setAudioStreamIndex: i => { p.calls.push('audio ' + i); },
        setSubtitleStreamIndex: i => { p.calls.push('subtitle ' + i); },
        setSecondarySubtitleStreamIndex: i => { p.calls.push('second subtitle ' + i); }
    };
    return Object.assign(p, more);
}

// A page with an audio player and a video player in the manager's list.
function page(options, more) {
    const window = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' }).window;
    const Events = eventsOf(window);
    const audio = standIn(window, Events, 'Audio'), video = standIn(window, Events, 'Video', more);
    const pm = makePlaybackManager(window, null, Object.assign({ players: [audio, video], errorDelay: 0 }, options));
    const events = [];
    ['playlistitemadd', 'playlistitemremove', 'playlistitemmove', 'repeatmodechange'].forEach(name =>
        [audio, video].forEach(p => Events.on(p, name, (e, data) => events.push(name + (data ? ' ' + JSON.stringify(data) : '')))));
    const play = async (...items) => {
        await pm.play({ items });
        await turns();
    };
    return { window, Events, audio, video, pm, events, play };
}
// What the server was asked and answered last, and what the player holds.
const last = list => list[list.length - 1];
const lastAnswer = t => {
    const a = last(t.pm.playbackInfos);
    return `${a.method} at ${a.startTicks}, audio ${a.audioStreamIndex}, subtitle ${a.subtitleStreamIndex}, at most ${a.maxBitrate}`;
};
const tracksOf = p => [p.audioStreamIndex, p.subtitleStreamIndex, p.secondarySubtitleStreamIndex];

// ---- the queue: its manager alone

// Q 4-9 and 33-43: entries get an id of their own, kept; the array is copied, the items are not. 87-101 and 45-51:
// queueNext goes after the entry playing, at the end with none. Q 129-151: a removal of as many ids as there are entries
// removes nothing.
function theQueueAlone() {
    const q = makePlayQueueManager();
    const items = [song('a'), song('b'), song('a')];
    items[2] = items[0]; // the same item twice: one id
    pinned('queue: an empty one', [q.getCurrentPlaylistItemId() === undefined, q.getCurrentPlaylistIndex(), q.getCurrentItem(), q.getNextItemInfo(), q.getRepeatMode()],
        [true, -1, null, null, 'RepeatNone']);
    q.setPlaylist(items);
    const [a, b] = items.map(i => i.PlaylistItemId);
    pinned('queue: set, no entry plays', [q.getCurrentPlaylistItemId(), q.getCurrentPlaylistIndex(), /^playlistItem\d+$/.test(a), a !== b], [null, -1, true, true]);
    items.length = 1;
    pinned('queue: the array given is copied', q.getPlaylist().length, 3);
    q.setPlaylistState(a);
    pinned('queue: an item that is there twice plays as its first entry', [q.getCurrentPlaylistIndex(), q.getCurrentItem() === items[0]], [0, true]);
    q.queueNext([song('n')]);
    q.queue([song('z')]);
    pinned('queue: queueNext after the entry playing, queue at the end, each with an id', [ids(q.getPlaylist()), new Set(q.getPlaylist().map(i => i.PlaylistItemId)).size], ['a,n,b,a,z', 4]);
    q.setPlaylistState('gone');
    q.queueNext([song('y')]);
    pinned('queue: queueNext with no entry playing: at the end', ids(q.getPlaylist()), 'a,n,b,a,z,y');
    q.getPlaylist().length = 0;
    pinned('queue: getPlaylist gives a copy', q.getPlaylist().length, 6);
    q.setPlaylistState(b);
    pinned('queue: the entry playing removed', [q.removeFromPlaylist([b, q.getPlaylist()[1].PlaylistItemId]), ids(q.getPlaylist())],
        [{ result: 'removed', isCurrentIndex: true }, 'a,a,z,y']);
    pinned('queue: as many ids as entries: nothing removed', [q.removeFromPlaylist(['w', 'x', 'y', 'z']), q.getPlaylist().length], [{ result: 'empty' }, 4]);
    q.setPlaylistIndex(2);
    const at = q.getCurrentItem().Id;
    q.setPlaylistIndex(-1);
    pinned('queue: setPlaylistIndex', [at, q.getCurrentPlaylistItemId()], ['z', null]);
    q.setPlaylistIndex(1);
    q.setPlaylist([song('p')]);
    pinned('queue: a new one leaves no entry playing', q.getCurrentPlaylistItemId(), null);
    q.setPlaylistIndex(0);
    q.setRepeatMode('RepeatAll');
    q.reset();
    pinned('queue: reset', [q.getPlaylist(), q.getCurrentPlaylistItemId(), q.getRepeatMode(), q.getShuffleMode()], [[], null, 'RepeatNone', 'Sorted']);
}

// ---- the queue: a move

// Q 153-183 and 281-283.
function aMove() {
    const q = makePlayQueueManager();
    const after = (id, index) => [q.movePlaylistItem(id, index).result, ids(q.getPlaylist())];
    q.setPlaylist([song('a'), song('b'), song('c')]);
    const [a, , c] = q.getPlaylist().map(i => i.PlaylistItemId);
    pinned('queue: a move down, up, to its own place, and of an id that is not there (the first entry goes)', [
        after(a, 2), after(c, 0), after(c, 0), after('gone', 1)
    ], [['moved', 'b,c,a'], ['moved', 'c,b,a'], ['noop', 'c,b,a'], ['moved', 'b,c,a']]);
    pinned('queue: a move past the end', thrown(() => q.movePlaylistItem(a, 3)), 'Error: newIndex out of bounds');
}

// ---- the queue: its repeat mode

// Q 193-200, 236-270 and 33-43 (a new queue: RepeatNone).
function theRepeatMode() {
    const q = makePlayQueueManager();
    q.setPlaylist([song('a'), song('b')]);
    const next = (mode, index) => {
        q.setRepeatMode(mode);
        q.setPlaylistIndex(index);
        const info = q.getNextItemInfo();
        return info && `${info.item.Id}@${info.index}`;
    };
    pinned('queue: what is next, by the repeat mode', [next('RepeatNone', 0), next('RepeatNone', 1), next('RepeatAll', 1), next('RepeatOne', 1), next('RepeatOne', -1)],
        ['b@1', null, 'a@0', 'b@1', null]);
    pinned('queue: a mode that is none', [thrown(() => q.setRepeatMode('Sometimes')), q.getRepeatMode()],
        ['TypeError: invalid value provided for setRepeatMode', 'RepeatOne']);
    q.setPlaylist([song('c')]);
    pinned('queue: a new queue repeats nothing', q.getRepeatMode(), 'RepeatNone');
}

// ---- the queue: through playbackManager

// 3108-3137, 3139-3157, 4252-4260: each change told to the player, and a removal that takes the entry playing, or all.
async function theQueueThroughTheManager() {
    const t = page();
    await t.play(song('a'), song('b'), song('c'), song('d'));
    const [a, b, c, d] = t.pm.playlist.map(i => i.PlaylistItemId);
    const names = async () => ids(await t.pm.getPlaylist()) + ' at ' + t.pm.getCurrentPlaylistIndex();
    pinned('manager: the entry playing by its id', [t.pm.getCurrentPlaylistItemId(), t.pm._playQueueManager.getCurrentItem().Id], [a, 'a']);
    t.pm.movePlaylistItem(a, 2);
    t.pm.movePlaylistItem(a, 2); // no change: nothing told
    pinned('manager: a move', [t.events.splice(0), await names()], [[`playlistitemmove {"playlistItemId":"${a}","newIndex":2}`], 'b,c,a,d at 2']);
    t.pm.setRepeatMode('RepeatAll');
    pinned('manager: the repeat mode', [t.events.splice(0), t.pm.getRepeatMode()], [['repeatmodechange'], 'RepeatAll']);
    await t.pm.removeFromPlaylist([b]);
    pinned('manager: an entry removed', [t.events.splice(0), await names()], [[`playlistitemremove {"playlistItemIds":["${b}"]}`], 'c,a,d at 1']);
    t.pm.removeFromPlaylist([a]);
    await turns();
    pinned('manager: the entry playing removed: the first plays', [await names(), t.audio.infos.map(i => i.item.Id).join()], ['c,d at 0', 'a,c']);
    t.events.length = 0;
    await t.pm.removeFromPlaylist([c, d]);
    await turns();
    pinned('manager: all removed: the player is stopped, and nothing told', [t.events, t.audio.src, t.pm.getCurrentPlayer(), await names()], [[], null, null, ' at -1']);
    pinned('manager: a removal of nothing', thrown(() => t.pm.removeFromPlaylist()), 'Error: Invalid playlistItemIds');
}

// ---- the queue: one that a test sets, and items that go from one queue to another

async function aQueueSetByATest() {
    const t = page();
    const items = [song('a'), song('b'), song('c')];
    t.pm.playlist = items;
    const unset = t.pm.index;
    t.pm.index = 1;
    pinned('manager: a queue that a test sets', [unset, t.pm.index, t.pm._playQueueManager.getNextItemInfo().item.Id], [-1, 1, 'c']);
    // 12.4 counts the entries of the whole page (Q 3), so an entry's id is no other's, whichever queue gave it
    const first = page(), second = page(), b = song('b');
    await first.play(b);
    await second.play(song('a'), b, song('c'));
    second.pm.nextTrack();
    await turns();
    second.pm.nextTrack();
    await turns();
    pinned('manager: an item from another queue', second.audio.infos.map(i => i.item.Id), ['a', 'b', 'c']);
}

// ---- the queue: a queue manager that a test replaces

// SyncPlay puts its own in place (syncPlay/ui/players/NoActivePlayer.js 44-45), and the manager asks that one: for the
// next entry (3216), for the queue (3073, 3243), and as a play sets it (2370-2372).
async function aReplacedQueueManager() {
    const t = page();
    await t.play(song('a'), song('b'));
    const own = makePlayQueueManager();
    own.setPlaylist([song('x'), song('y'), song('z')]);
    own.setPlaylistIndex(1);
    t.pm._playQueueManager = own;
    t.pm.nextTrack();
    await turns();
    const played = [t.audio.infos[1].item.Id, ids(await t.pm.getPlaylist())];
    t.pm.previousTrack();
    await turns();
    played.push(t.audio.infos[2].item.Id);
    t.pm.setCurrentPlaylistItem(own.getPlaylist()[0].PlaylistItemId);
    await turns();
    played.push(t.audio.infos[3].item.Id);
    await t.play(song('new'));
    pinned('manager: another queue manager in its place decides', [played, ids(own.getPlaylist()), own.getCurrentPlaylistIndex()], [['z', 'x,y,z', 'y', 'x'], 'new', 0]);
}

// ---- intros before a film

// 2347-2375: the intros go first in the queue and the first of them plays, with the film's fullscreen and nothing else
// of its play options; the film plays next with its own.
async function introsFirst() {
    const asked = [];
    const t = page({ intros: item => { asked.push(item.Id); return [film('i1'), film('i2')]; } });
    await t.pm.play({ items: [film('f')], audioStreamIndex: 2, mediaSourceId: 'f' });
    await turns();
    const first = [lastAnswer(t), ids(t.pm.playlist), t.pm.index];
    t.pm.nextTrack();
    await turns();
    t.pm.nextTrack();
    await turns();
    pinned('intros: first in the queue, without the film\'s options; the film with its own', [asked, first, t.video.infos.map(i => i.item.Id), lastAnswer(t)],
        [['f'], ['DirectPlay at undefined, audio undefined, subtitle undefined, at most 140000000', 'i1,i2,f', 0], ['i1', 'i2', 'f'],
            'Transcode at undefined, audio 2, subtitle undefined, at most 140000000']);
}

// getIntros 265-270.
async function noIntros() {
    const asked = [];
    const t = page({ intros: item => { asked.push(item.Id); return [film('i1')]; } });
    const queues = [];
    for (const o of [{ items: [song('s')] }, { items: [film('t', { Type: 'TvChannel' })] }, { items: [film('r', { Status: 'InProgress' })] },
        { items: [film('p')], startPositionTicks: 5 }, { items: [film('q'), film('q2')], startIndex: 1 }, { items: [film('w')], fullscreen: false }]) {
        await t.pm.play(o);
        await turns();
        queues.push(ids(t.pm.playlist));
    }
    pinned('intros: none for a song, a channel, a recording under way, a start part-way or further on, or a play that is not fullscreen',
        [asked, queues], [[], ['s', 't', 'r', 'p', 'q,q2', 'w']]);
}

// ---- tracks: a start's

// 3374-3382 (the player's data from the media source's defaults), 2742-2756 (a second subtitle only where both can be
// shown), 2181-2244 (its state), 4166-4196 (the lists, in itemHelper.sortTracks' order).
async function aStartsTracks() {
    const t = page();
    await t.play(film('f', { MediaStreams: AUDIOS.concat(SUBS), DefaultAudioStreamIndex: 1, DefaultSubtitleStreamIndex: 3 }));
    const state = t.pm.getPlayerState().PlayState;
    pinned('tracks: a start\'s, on the player and in its state', [tracksOf(t.video), [state.AudioStreamIndex, state.SubtitleStreamIndex, state.SecondarySubtitleStreamIndex]],
        [[1, 3, -1], [1, 3, -1]]);
    // getTextTracks (2954-2985): the subtitles beside the stream, for the player
    const texts = t.video.infos[0].textTracks;
    pinned('tracks: the subtitles beside the stream, given to the player', [texts.map(x => [x.index, x.isDefault, x.language, x.format]), texts[0].url, t.video.infos[0].tracks.length],
        [[[3, true, 'und', 'subrip'], [4, false, 'fre', 'subrip']], 'http://srv/Videos/f/f/Subtitles/3/0/Stream.vtt', 2]);
    const heard = [];
    t.Events.on(t.pm, 'playbackstart', (e, p, s) => heard.push([s.IsFirstItem, s.IsFullscreen]));
    await t.pm.play({ items: [film('f'), film('g')], fullscreen: false });
    await turns();
    t.pm.nextTrack();
    await turns();
    pinned("tracks: what 'playbackstart' says beside them (3392-3393)", heard, [[true, false], [false, true]]);
    await t.play(film('f', { MediaStreams: AUDIOS.concat(SUBS), DefaultAudioStreamIndex: 1, DefaultSubtitleStreamIndex: 3 }));
    pinned('tracks: the lists', [t.pm.audioTracks().map(s => s.Index), t.pm.subtitleTracks().map(s => s.Index), t.pm.getSubtitleStream(t.video, 5).Codec],
        [[1, 2], [5, 6, 3, 4], 'ass']);
    const bare = page();
    await bare.play(film('f', { MediaStreams: [{ Type: 'Subtitle', Index: 9 }, { Type: 'Subtitle', Index: 8 }] }));
    pinned('tracks: streams without their flags stay in their order', bare.pm.subtitleTracks().map(s => s.Index), [9, 8]);
    // a track named with its media source; without the source's id the server reads neither (MediaInfoHelper.cs 215-220)
    const asked = { items: [film('f', { MediaStreams: AUDIOS.concat(SUBS) })], audioStreamIndex: 2, subtitleStreamIndex: 6 };
    await t.pm.play(asked);
    await turns();
    const unnamed = tracksOf(t.video), beside = /SubtitleStreamIndex/.test(t.video.src);
    await t.pm.play(Object.assign(asked, { mediaSourceId: 'f' }));
    await turns();
    pinned('tracks: those asked for count with their media source named', [unnamed.slice(0, 2), beside, tracksOf(t.video), /&AudioStreamIndex=2&SubtitleStreamIndex=6&/.test(t.video.src)],
        [[1, null], false, [2, 6, -1], true]);
    await t.pm.play(Object.assign(asked, { subtitleStreamIndex: 3 }));
    await turns();
    pinned('tracks: subtitles beside the stream are not in its address (StreamInfo.cs 949-959)', [t.pm.playMethod(t.video), /SubtitleStreamIndex/.test(t.video.src)], ['Transcode', false]);
}

// ---- what the server answers for an audio item, a container of several names, and a second audio track

async function theServersAnswers() {
    // StreamBuilder.cs 78-225: no track is named for audio
    const t = page();
    await t.play(song('s', { Container: 'flac', AudioCodec: 'flac', DefaultAudioStreamIndex: 0 }));
    pinned('server: a song\'s transcode names no track', [t.audio.audioStreamIndex, /AudioStreamIndex/.test(t.audio.src), t.pm.playMethod(t.audio)], [undefined, false, 'Transcode']);
    // MediaSourceInfo.cs 175-207: its codec is that of its default audio stream, else of its first
    const codecs = async streams => {
        await t.play(song('s', { AudioCodec: undefined, MediaStreams: streams.map(s => Object.assign({ Type: 'Audio' }, s)) }));
        return t.pm.playMethod(t.audio);
    };
    pinned('server: a song direct-plays by its own streams', [await codecs([{ Codec: 'mp3' }]), await codecs([{ Codec: 'flac' }, { Codec: 'mp3' }]), await codecs([{ Codec: 'flac' }, { Codec: 'mp3', IsDefault: true }])],
        ['DirectPlay', 'Transcode', 'DirectPlay']);
    // 1356-1375: a film's codecs are its streams', and one without an audio stream has none to check
    const filmMethod = async streams => {
        await t.play(film('f', { VideoCodec: undefined, MediaStreams: streams }));
        return t.pm.playMethod(t.video);
    };
    pinned('server: a film direct-plays by its own streams', [await filmMethod([{ Type: 'Video', Codec: 'hevc', Index: 0 }, AUDIOS[1]]), await filmMethod([{ Type: 'Video', Codec: 'h264', Index: 0 }, AUDIOS[1]]), await filmMethod([AUDIOS[1]])],
        ['Transcode', 'DirectPlay', 'Transcode']);
    const mp3Only = page(null, { getDeviceProfile: () => Promise.resolve({ DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'mp3' }] }) });
    await mp3Only.play(film('f', { MediaStreams: [AUDIOS[0]] }));
    pinned('server: a film without sound', [mp3Only.pm.playMethod(mp3Only.video), mp3Only.video.audioStreamIndex], ['DirectPlay', undefined]);
    // 408-435 and 843: the first of the container's names that the profile takes
    await t.play(film('f', { Container: 'mov,mp4,m4a,3gp,3g2,mj2' }));
    const info = last(t.video.infos);
    pinned('server: a container of several names', [info.playMethod, /\/stream\.mp4\?/.test(info.url), info.mimeType, info.mediaSource.Container], ['DirectPlay', true, 'video/mp4', 'mp4']);
    // 753-755 and 843: by the profile that took it, not by another that takes one of its names
    const chrome = { DirectPlayProfiles: [{ Type: 'Video', Container: 'mov', VideoCodec: 'h264' }, { Type: 'Video', Container: 'mp4,m4v', VideoCodec: 'hevc' }], TranscodingProfiles: [] };
    const hevc = page(null, { getDeviceProfile: () => Promise.resolve(chrome) });
    await hevc.play(film('f', { Container: 'mov,mp4,m4a', MediaStreams: [{ Type: 'Video', Codec: 'hevc', Index: 0 }, AUDIOS[1]] }));
    pinned('server: a container of several names, by the profile that takes the film', [hevc.video.infos[0].playMethod, hevc.video.infos[0].mimeType], ['DirectPlay', 'video/mp4']);
    // 743-748: over the limit no profile took it, so the first that takes one of its names
    hevc.pm.setMaxStreamingBitrate({ maxBitrate: 1000000 });
    await turns();
    pinned('server: a container of several names, transcoded', [hevc.video.infos[1].playMethod, hevc.video.infos[1].mediaSource.Container], ['Transcode', 'mov']);
    // browserDeviceProfile.js 990-1047: only a browser that can't switch the element's tracks refuses a second one
    const able = page(null, { getDeviceProfile: () => Promise.resolve(Object.assign({}, PROFILE, { CodecProfiles: [] })) });
    const aacOnly = page(null, { getDeviceProfile: () => Promise.resolve(Object.assign({}, PROFILE, { CodecProfiles: [Object.assign({ Codec: 'aac' }, PROFILE.CodecProfiles[0])] })) });
    const methods = [];
    for (const p of [page(), able, aacOnly]) {
        await p.pm.play({ items: [film('f')], audioStreamIndex: 2, mediaSourceId: 'f' });
        await turns();
        methods.push(p.pm.playMethod(p.video));
    }
    pinned('server: a second audio track, by the profile', methods, ['Transcode', 'DirectPlay', 'DirectPlay']);
}

// ---- a song on a player that asks the server nothing

// 419-431 and 309-356: its universal address, from the profile, with the quality and the start; no tracks; 'Transcode'.
async function aUniversalAddress() {
    const t = page({ answer: () => { throw new Error('asked'); } });
    t.audio.useServerPlaybackInfoForAudio = undefined;
    await t.pm.play({ items: [song('s', { Container: 'flac' })], startPositionTicks: 50 });
    await turns();
    const info = t.audio.infos[0], url = new URL(info.url), q = k => url.searchParams.get(k);
    pinned('a song: 12.4\'s universal address, without asking the server', [url.pathname, q('Container'), q('MaxStreamingBitrate'), q('StartTimeTicks'), q('TranscodingContainer'), q('PlaySessionId') === info.playSessionId,
        t.pm.playbackInfos.length], ['/Audio/s/universal', 'mp3|mp3', '140000000', '50', 'mp3', true, 0]);
    pinned('a song: its method, offset, type and tracks', [info.playMethod, info.transcodingOffsetTicks, info.playerStartPositionTicks, info.mimeType, t.pm.audioTracks(), t.audio.audioStreamIndex],
        ['Transcode', 0, 50, 'audio/', [], undefined]);
}

// ---- tracks: an audio track the player switches

// 1341-1364: a direct play, a player that can, and a codec its profile takes: the player is told, no change of stream.
async function anAudioTrackSwitched() {
    const t = page(null, { switches: true });
    await t.play(film('f', { MediaStreams: AUDIOS.concat([{ Type: 'Audio', Codec: 'dts', Index: 7 }]) }));
    t.pm.setAudioStreamIndex(2);
    const atOnce = t.video.audioStreamIndex; // set once the profile has come
    await turns();
    pinned('audio track: the player switches it itself', [atOnce, t.video.audioStreamIndex, t.video.calls, t.pm.changes.length], [1, 2, ['audio 2'], 0]);
    t.pm.setAudioStreamIndex(7);
    await turns();
    pinned('audio track: a codec the profile does not take: the stream changes', [t.pm.getAudioStreamIndex(), t.video.calls, t.pm.changes.map(c => c.params)],
        [7, ['audio 2'], [{ AudioStreamIndex: 7 }]]);
}

// ---- tracks: an audio track the player cannot switch

async function anAudioTrackReloaded() {
    const t = page();
    await t.play(film('f'));
    t.video.ms = 42000;
    t.pm.setAudioStreamIndex(2);
    const atOnce = t.video.audioStreamIndex; // the player's data names it before the server has answered
    await turns();
    pinned('audio track: a player that cannot switch it: a new stream from the position', [atOnce, lastAnswer(t), t.video.calls, t.pm.isPlaying(), t.video.infos[1].fullscreen],
        [2, 'Transcode at 420000000, audio 2, subtitle undefined, at most 140000000', [], true, true]);
}

// ---- tracks: subtitles

// 1526-1583, each from the one before: beside the stream, burnt in, off, in a direct play's file, off.
async function subtitles() {
    const t = page();
    await t.play(film('f', { MediaStreams: AUDIOS.concat(SUBS) }));
    const step = async index => {
        t.pm.setSubtitleStreamIndex(index);
        const at = t.pm.getSubtitleStreamIndex();
        await turns();
        const line = `${at}: ${t.video.calls.join(', ') || 'nothing'}; ${t.pm.changes.map(c => JSON.stringify(c.params)).join() || 'no change'}; ${t.pm.playMethod(t.video)}`;
        t.video.calls.length = t.pm.changes.length = 0;
        return line;
    };
    t.pm.setSubtitleStreamIndex(-1); // none shown, none asked for: nothing happens
    pinned('subtitles: none for none', [t.video.calls, t.video.subtitleStreamIndex === undefined], [[], true]);
    pinned('subtitles: each change', [await step(3), await step(6), await step(3), await step(5), await step(-1),
        await step(6), await step(5), await step(-1), await step(6), await step(-1)], [
        '3: subtitle 3; no change; DirectPlay',
        '6: subtitle -1; {"SubtitleStreamIndex":6}; Transcode',
        // 1557-1561: burnt in no more
        '3: subtitle 3; {"SubtitleStreamIndex":-1}; DirectPlay',
        '5: subtitle 5; no change; DirectPlay',
        '-1: subtitle -1; no change; DirectPlay',
        '6: subtitle -1; {"SubtitleStreamIndex":6}; Transcode',
        // in the file, but the stream is a transcode: into it (1571-1574). The server direct-plays this one, so taking it
        // off again changes nothing
        '5: subtitle -1; {"SubtitleStreamIndex":5}; DirectPlay',
        '-1: subtitle -1; no change; DirectPlay',
        '6: subtitle -1; {"SubtitleStreamIndex":6}; Transcode',
        '-1: subtitle -1; {"SubtitleStreamIndex":-1}; DirectPlay'
    ]);
    // a transcode with the file's subtitles in it: out of the stream, a new one (1546-1549)
    const over = page({ inNetwork: false, bandwidth: 1000000 });
    await over.play(film('f', { MediaStreams: AUDIOS.concat(SUBS), DefaultSubtitleStreamIndex: 5 }));
    over.pm.setSubtitleStreamIndex(-1);
    await turns();
    pinned('subtitles: off, in a transcode that carries them', [over.pm.changes.map(c => c.params), lastAnswer(over)],
        [[{ SubtitleStreamIndex: -1 }], 'Transcode at 0, audio 1, subtitle -1, at most 1000000']);
}

// ---- tracks: two subtitles at once

// 1585-1618 and 885-897: a second one is text beside the stream; the first one's end takes it away; a player's throw is
// logged, and its data stays.
async function twoSubtitles() {
    const t = page();
    await t.play(film('f', { MediaStreams: AUDIOS.concat(SUBS), DefaultSubtitleStreamIndex: 3 }));
    t.pm.setSecondarySubtitleStreamIndex(5); // in the file: refused
    const refused = [t.video.calls.slice(), t.pm.getSecondarySubtitleStreamIndex()];
    t.pm.setSecondarySubtitleStreamIndex(4);
    const second = [t.video.calls.splice(0), t.pm.getSecondarySubtitleStreamIndex()];
    t.pm.setSubtitleStreamIndex(3); // still text beside the stream: the second one stays
    const kept = [t.video.calls.splice(0), t.pm.getSecondarySubtitleStreamIndex()];
    t.pm.currentMediaSource(t.video).MediaStreams.push(ASS_BESIDE);
    t.pm.setSubtitleStreamIndex(7); // one that has no pair
    const unpaired = [t.video.calls.splice(0), tracksOf(t.video)];
    t.pm.setSubtitleStreamIndex(3);
    t.pm.setSecondarySubtitleStreamIndex(4);
    t.video.calls.length = 0;
    t.pm.setSubtitleStreamIndex(-1);
    const off = [t.video.calls.splice(0), tracksOf(t.video)];
    const can = (Codec, DeliveryMethod) => t.pm.trackHasSecondarySubtitleSupport({ Codec, DeliveryMethod });
    pinned('second subtitles: which tracks', [can('subrip', 'External'), can('SUBRIP', 'Embed'), can('ASS', 'External'), t.pm.trackHasSecondarySubtitleSupport(undefined)], [true, false, false, false]);
    t.video.setSecondarySubtitleStreamIndex = () => { throw new Error('no'); };
    t.pm.setSecondarySubtitleStreamIndex(4);
    t.video.supports = () => false;
    pinned('second subtitles', [refused, second, kept, unpaired, off, t.pm.getSecondarySubtitleStreamIndex(), t.pm.playerHasSecondarySubtitleSupport()],
        [[[], -1], [['second subtitle 4'], 4], [['subtitle 3'], 4], [['subtitle 7', 'second subtitle -1'], [1, 7, -1]],
            [['subtitle -1', 'second subtitle -1'], [1, -1, -1]], -1, false]);
}

// ---- quality: a limit

// 1410-1444: a new stream under the limit, from where the player is once the endpoint has answered.
async function aLimit() {
    const t = page();
    await t.play(film('f'));
    const before = t.pm.getMaxStreamingBitrate();
    t.video.ms = 10000;
    t.pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: false, maxBitrate: 3000000 });
    const atOnce = t.pm.changes.length;
    t.video.ms = 11000;
    await turns();
    pinned('quality: a limit under the film\'s bitrate', [before, atOnce, lastAnswer(t), t.pm.getMaxStreamingBitrate(), t.pm.enableAutomaticBitrateDetection()],
        [140000000, 0, 'Transcode at 110000000, audio 1, subtitle undefined, at most 3000000', 3000000, false]);
}

// ---- quality: Auto

// The connection is tested (gate 'bitrate') before the change, and the position read after it.
async function auto() {
    const t = page({ inNetwork: false, bandwidth: 6000000 });
    await t.play(film('f'));
    const started = lastAnswer(t);
    t.pm.hold('bitrate');
    t.pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: true });
    await turns();
    const waiting = [t.pm.held('bitrate'), t.pm.changes.length];
    t.video.ms = 5000;
    t.pm.release('bitrate');
    await turns();
    pinned('quality: Auto', [started, waiting, lastAnswer(t), t.pm.enableAutomaticBitrateDetection()], [
        'Transcode at undefined, audio undefined, subtitle undefined, at most 6000000', [1, 0],
        'Transcode at 50000000, audio 1, subtitle undefined, at most 6000000', true]);
    // bitrateTest.ts 188-189
    const home = page({ bandwidth: 6000000 });
    await home.play(film('f'));
    pinned('quality: Auto on the server\'s own network: 140 Mbps at least', lastAnswer(home), 'DirectPlay at undefined, audio undefined, subtitle undefined, at most 140000000');
}

// ---- quality: a limit saved for the next play

// appSettings.js 56-89, by the media type and the network; detectBitrate, 2606-2633. Music at home has no limit.
async function aSavedLimit() {
    // appSettings.js 71-73: a change that names no bitrate leaves the saved one
    const kept = page();
    await kept.play(film('f'));
    for (const o of [{ maxBitrate: 3000000 }, {}]) {
        kept.pm.setMaxStreamingBitrate(o);
        await turns();
    }
    await kept.play(film('f'));
    pinned('quality: a change without a bitrate leaves the saved limit', last(kept.pm.playbackInfos).maxBitrate, 3000000);
    let saved = {};
    const limits = async (inNetwork, item) => { // each on a page of its own, with what the device saved so far
        const t = page({ inNetwork });
        const settings = makeDeps(t.window, t.pm, { settings: saved }).appSettings;
        await t.play(item);
        const first = t.pm.playbackInfos[0].maxBitrate;
        t.pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: false, maxBitrate: 3000000 });
        await turns();
        await t.play(item);
        saved = Object.fromEntries(settings.map);
        return [first, last(t.pm.playbackInfos).maxBitrate];
    };
    const again = page();
    makeDeps(again.window, again.pm, { settings: { 'enableautobitratebitrate-Video-true': 'false', 'maxbitrate-Video-true': 2000000 } });
    await again.play(film('f'));
    pinned('quality: a page opened with a saved limit plays under it', last(again.pm.playbackInfos).maxBitrate, 2000000);
    pinned('quality: a limit kept for a video, and for music away from home only', [await limits(true, film('f')), await limits(true, song('s')), await limits(false, song('s'))],
        [[140000000, 3000000], [140000000, 140000000], [140000000, 3000000]]);
    pinned('quality: saved under 12.4\'s keys', saved, {
        'maxbitrate-Video-true': '3000000', 'enableautobitratebitrate-Video-true': 'false',
        'enableautobitratebitrate-Audio-true': 'true',
        'maxbitrate-Audio-false': '3000000', 'enableautobitratebitrate-Audio-false': 'false' });
}

// ---- quality: a plugin's wrap of the two settings, as DogEar's of a book that needs no test of the connection

async function aWrappedSetting() {
    const t = page({ inNetwork: false });
    const settings = makeDeps(t.window, t.pm).appSettings; // as a plugin gets them
    const asked = [];
    settings.enableAutomaticBitrateDetection = (...a) => { asked.push(['auto', ...a]); return false; };
    settings.maxStreamingBitrate = (...a) => { asked.push(['limit', ...a]); return 0; };
    await t.play(film('f'));
    pinned('quality: the settings asked before a play', asked.slice(0, 2), [['auto', false, 'Video'], ['limit', false, 'Video']]);
    const { method, maxBitrate } = last(t.pm.playbackInfos);
    pinned('quality: a play told not to test the connection, with no limit', [method, maxBitrate === undefined, settings.map.size], ['DirectPlay', true, 0]);
    delete settings.enableAutomaticBitrateDetection;
    delete settings.maxStreamingBitrate;
    await t.play(film('f'));
    pinned('quality: the wraps taken off, the connection tested', last(t.pm.playbackInfos).maxBitrate, 140000000);
    // 2632: detectBitrate's catch
    settings.set('maxbitrate-Video-false', 4000000);
    settings.enableAutomaticBitrateDetection = () => { throw new Error('a wrap that fails'); };
    await t.play(film('f'));
    pinned('quality: a wrap that fails: the play goes on, under the saved limit', [last(t.pm.playbackInfos).maxBitrate, t.pm.failedPlays.length], [4000000, 0]);
}

// ---- quality: a player that sets its own (1376-1378, 1397-1399, 1412-1414)

async function itsOwnQuality() {
    const told = [];
    const t = page(null, { getMaxStreamingBitrate: () => 7, enableAutomaticBitrateDetection: () => 'its own', setMaxStreamingBitrate: o => told.push(o.maxBitrate) });
    await t.play(film('f'));
    t.pm.setMaxStreamingBitrate({ maxBitrate: 9 });
    await turns();
    pinned('quality: a player that sets its own', [t.pm.getMaxStreamingBitrate(), t.pm.enableAutomaticBitrateDetection(), told, t.pm.changes.length], [7, 'its own', [9], 0]);
}

// ---- the rest of a player's data: a session id of its own, or its stream's (773-784)

async function itsSession() {
    const t = page();
    await t.play(film('f', { Bitrate: 200000000 }));
    const streams = [t.pm.playSessionId(t.video), t.pm.playSessionId(t.audio), t.pm.playbackStartTime(t.audio), thrown(() => t.pm.playSessionId({ isLocalPlayer: true }))];
    t.video.playSessionId = () => 'its own';
    pinned('a player\'s session', [streams, t.pm.playSessionId(t.video)], [['ps1', null, null, 'Error: not modelled: a player that is not in the list (undefined)'], 'its own']);
    t.pm.hold('stopEncoding');
    t.pm.setAudioStreamIndex(2);
    await turns();
    pinned('a player\'s own session: in its state and its reports, and a change of stream', [t.pm.getPlayerState().PlayState.PlaySessionId, t.pm.held('stopEncoding')], ['its own', 1]);
    // asked before anything of the change (1722), even of a player whose stream has none
    const direct = page();
    await direct.play(film('f'));
    direct.video.playSessionId = () => 'its own';
    direct.pm.hold('stopEncoding');
    direct.pm.setAudioStreamIndex(2);
    await turns();
    pinned('a player\'s own session is stopped as the stream changes', direct.pm.held('stopEncoding'), 1);
}

// ---- a change of stream: what it asks for

// 1731-1756: the player's tracks and quality, read as the device profile comes; 1772-1776: set on the player once the
// server has answered.
async function whatAChangeAsks() {
    const t = page();
    await t.play(film('f', { MediaStreams: AUDIOS.concat(SUBS), DefaultSubtitleStreamIndex: 3 }));
    t.pm.hold('changeInfo');
    t.pm.setSubtitleStreamIndex(6);
    t.video.audioStreamIndex = 2;
    await turns();
    t.video.audioStreamIndex = 1; // too late to be asked for, and put back by the answer
    t.pm.release('changeInfo');
    await turns();
    pinned('a change of stream: the tracks as the profile came', [lastAnswer(t), tracksOf(t.video)],
        ['Transcode at 0, audio 2, subtitle 6, at most 140000000', [2, 6, -1]]);
}

// ---- a change of stream: a stop on its way

// currentMediaSource (1756) of a player that holds nothing any more.
async function aStopOnTheWay() {
    const t = page();
    await t.play(film('f'));
    let profile;
    t.video.getDeviceProfile = () => new t.window.Promise(resolve => { profile = resolve; });
    t.pm.setAudioStreamIndex(2);
    await t.pm.stop();
    await turns();
    profile(PROFILE);
    await turns();
    pinned('a change of stream after a stop: nothing asked, nothing plays', [t.pm.failedChanges, t.pm.playbackInfos.length, t.video.infos.length], [[{ error: "Cannot read properties of null (reading 'Id')" }], 1, 1]);
    // a player that switches the track itself (1355-1362)
    const own = page(null, { switches: true });
    await own.play(film('f'));
    own.video.getDeviceProfile = () => new own.window.Promise(resolve => { profile = resolve; });
    own.pm.setAudioStreamIndex(2);
    await own.pm.stop();
    profile(PROFILE);
    await turns();
    pinned('a track switched after a stop: nothing is switched', [own.pm.failedChanges.length, own.video.calls], [1, []]);
}

// ---- a change of stream: no address to play

// 1765-1770: the server refuses both ways.
async function noAddress() {
    let method = 'DirectPlay';
    const t = page({ answer: () => method });
    await t.play(film('f', { SupportsTranscoding: false }));
    method = 'Neither';
    t.pm.setAudioStreamIndex(2);
    await turns();
    pinned('a change of stream with no address: the playback is cancelled', [t.pm.getCurrentPlayer(), t.pm.messages, t.video.infos.length],
        [null, ['PlaybackError.NO_MEDIA_ERROR'], 1]);
}

// ---- plugins: interceptors by priority

const interceptor = (name, priority, intercept) => ({ type: 'preplayintercept', name, priority, intercept });
function pluginPage(...plugins) {
    const window = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' }).window;
    const Events = eventsOf(window), pluginManager = makePluginManager(window);
    const video = standIn(window, Events, 'Video');
    const pm = makePlaybackManager(window, null, { players: [video], errorDelay: 0, pluginManager });
    plugins.forEach(pluginManager.register);
    return { window, Events, pluginManager, video, pm };
}

// 2458-2496: one after the other, the lowest priority first (none: 0), each given the same copy of the play's options.
async function interceptorsInOrder() {
    const seen = [], given = [];
    let let2;
    const intercept = (name, wait) => o => { seen.push(name); given.push(o); return wait || Promise.resolve(); };
    const t = pluginPage(interceptor('late', 5, intercept('late')), interceptor('first', -1, intercept('first')),
        interceptor('second', undefined, intercept('second', new Promise(r => { let2 = r; }))));
    t.pm.play({ items: [film('f')], startPositionTicks: 70 });
    await turns();
    const waiting = [seen.slice(), t.video.infos.length];
    let2();
    await turns();
    pinned('interceptors: by priority, each after the one before', [waiting, seen, t.video.infos.length], [[['first', 'second'], 0], ['first', 'second', 'late'], 1]);
    const o = given[0];
    pinned('interceptors: what they are given', [given.every(g => g === o), o !== t.pm.playlist[0].playOptions, o.item.Id, o.mediaType, o.fullscreen, o.startPositionTicks, o.isFirstItem],
        [true, true, 'f', 'Video', true, 70, true]);
    t.pm.nextTrack();
    t.pm.queue({ items: [film('g')] });
    t.pm.nextTrack();
    await turns();
    pinned('interceptors: asked for a next item too, no first one', [last(given).item.Id, last(given).isFirstItem], ['g', false]);
}

// ---- plugins: an interceptor that refuses

// onInterceptorRejection (2430-2434) and playInternal's last catch (2411-2416): what plays is cancelled, the next
// interceptor isn't asked, and the play's promise resolves all the same.
async function aRefusal() {
    let refuse = false;
    const later = [], cancelled = [];
    const t = pluginPage(interceptor('a', 1, () => (refuse ? Promise.reject() : Promise.resolve())), interceptor('b', 2, () => { later.push(1); return Promise.resolve(); }));
    t.Events.on(t.pm, 'playbackcancelled', () => cancelled.push(1));
    await t.pm.play({ items: [film('f'), film('g')] });
    await turns();
    refuse = true;
    t.pm.nextTrack();
    await turns();
    pinned('interceptors: a refusal cancels what plays', [cancelled.length, t.pm.getCurrentPlayer(), later.length, t.video.infos.length, t.pm.failedPlays, t.pm.messages],
        [1, null, 1, 1, [{ itemId: 'g', error: 'refused by an interceptor' }], []]);
    const again = await t.pm.play({ items: [film('f')] }).then(() => 'resolved', () => 'rejected');
    pinned('interceptors: the refused play resolves', again, 'resolved');
}

// ---- plugins: an interceptor that gives no promise

// 12.4 calls .then on what intercept() returns (2489): the first plugin's TypeError refuses the play (2459's promise).
async function noPromise() {
    const t = pluginPage(interceptor('careless', 1, () => undefined));
    await t.pm.play({ items: [film('f')] });
    await turns();
    const thrower = pluginPage(interceptor('thrower', 1, () => { throw new Error('no'); }));
    await thrower.pm.play({ items: [film('f')] });
    await turns();
    pinned('interceptors: one that returns no promise, or throws, refuses', [t, thrower].map(p => [p.video.infos.length, p.pm.failedPlays.length]), [[0, 1], [0, 1]]);
}

// ---- plugins: a player registered later

// pluginManager.js 116-119 and 3764-3770: 'registered' for every plugin; a media player joins the list by its priority.
async function registeredLater() {
    const t = pluginPage();
    const heard = [];
    t.Events.on(t.pluginManager, 'registered', (e, plugin) => heard.push(plugin.name));
    const better = Object.assign(standIn(t.window, t.Events, 'Video'), { type: 'mediaplayer', name: 'better', priority: -1 });
    t.pluginManager.register(better);
    t.pluginManager.register({ type: 'screensaver', name: 'fish' });
    await t.pm.play({ items: [film('f')] });
    await turns();
    pinned('plugins: a player registered later', [heard, t.pm.getPlayers().map(p => p.name), t.pm.getCurrentPlayer() === better, better.isLocalPlayer, t.pluginManager.ofType('screensaver').length],
        [['better', 'fish'], ['better', 'Video player'], true, true, 1]);
    // one registered before the manager is made joins too
    const early = makePluginManager(t.window);
    early.register(standInOf(t, 'early'));
    pinned('plugins: a player registered before', makePlaybackManager(t.window, null, { players: [], pluginManager: early }).getPlayers().map(p => p.name), ['early']);
    pinned('plugins: only with a list', thrown(() => makePlaybackManager(t.window, null, { pluginManager: early })), 'Error: options.pluginManager needs options.players');
}
const standInOf = (t, name) => Object.assign(standIn(t.window, t.Events, 'Video'), { type: 'mediaplayer', name });

// ---- the spinner

// Shown by play() (2128-2130) and again after the interceptors (2403-2405), for a fullscreen play; hidden as the play
// has started (2373, 2771), or as it failed (2411-2416).
async function theSpinner() {
    const log = [];
    const t = page({ loading: { show: () => log.push('show'), hide: () => log.push('hide') } });
    await t.play(film('f'));
    const started = log.splice(0);
    await t.pm.play({ items: [film('g')], fullscreen: false });
    await turns();
    const small = log.splice(0);
    await t.play(film('x', { MediaType: 'Other' }));
    const nobody = log.splice(0);
    t.video.getDeviceProfile = () => Promise.reject(new Error('no profile'));
    await t.play(film('f'));
    pinned('the spinner: a play, one that is not fullscreen, one that nobody takes, one that fails', [started, small, nobody, log],
        [['show', 'show', 'hide', 'hide'], ['hide', 'hide'], ['show', 'show', 'hide'], ['show', 'show', 'hide']]);
    // a book of its own player: 2294 for one that starts a play, 2666 and 2671 for one the queue reaches
    log.length = 0;
    const reader = Object.assign(standIn(t.window, t.Events, 'Book'), { priority: -1 });
    t.pm.attach(reader);
    const ebook = id => ({ Id: id, Name: id, Type: 'Book', MediaType: 'Book', ServerId: 'srv1', Path: '/books/' + id });
    await t.play(ebook('b'));
    const alone = log.splice(0);
    await t.play(song('s'));
    await t.pm.queue({ items: [ebook('c'), ebook('d')] });
    log.length = 0;
    t.pm.nextTrack();
    await turns();
    const reached = log.splice(0);
    reader.play = () => Promise.reject(new Error('unreadable'));
    t.pm.nextTrack();
    await turns();
    pinned('the spinner: books', [alone, reached, log], [['show', 'hide'], ['show', 'hide'], ['show', 'hide']]);
}

// ---- the run

const SECTIONS = [theQueueAlone, aMove, theRepeatMode, theQueueThroughTheManager, aQueueSetByATest, aReplacedQueueManager, introsFirst, noIntros,
    aStartsTracks, theServersAnswers, aUniversalAddress, anAudioTrackSwitched, anAudioTrackReloaded, subtitles, twoSubtitles, aLimit, auto, aSavedLimit, aWrappedSetting, itsOwnQuality, itsSession,
    whatAChangeAsks, aStopOnTheWay, noAddress, interceptorsInOrder, aRefusal, noPromise, registeredLater, theSpinner];

run(async () => {
    for (const section of SECTIONS) {
        try {
            await section();
        } catch (e) {
            check(section.name + ' runs to its end', false, (e && e.stack) || e);
        }
    }
});
