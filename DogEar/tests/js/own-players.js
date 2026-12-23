'use strict';
// Jellyfin's own players beside DogEar's, for player.test.js and audiobooks.test.js (not a suite itself): jellyfin-web
// 12.4's audio player and video player (tools/fake-jellyfin-players.js), for the shared fake's list of players
// (tools/fake-jellyfin.js, options.players). A song that is stopped, or gives way to another player's item, fades out
// first, as in a browser: 0.6 s. The suites' setups take own (or __own): true for a browser, 'android' for the Android app,
// which adds a video player of its own.
const { makeHtmlAudioPlayer, makeHtmlVideoPlayer } = require('../../../tools/fake-jellyfin-players');

// The Android app's video player, ExoPlayer (jellyfin-android v2.7.3, app/src/main/assets/native/ExoPlayerPlugin.js): it
// comes first for a video, and keeps a queue of its own (getPlaylist). Its play() hands the ids of the items it is given
// to the app (loads: what the app was asked to load, in order). It triggers no event.
function makeExoPlayer(window) {
    const loads = [];
    return {
        name: 'ExoPlayer', type: 'mediaplayer', id: 'exoplayer', priority: -1, isLocalPlayer: true, loads,
        async play(options) {
            options.ids = options.items.map(item => item.Id);
            delete options.items;
            loads.push(JSON.parse(JSON.stringify(options)));
        },
        canPlayMediaType: mediaType => mediaType === 'Video',
        canPlayItem: (item, playOptions) => playOptions.fullscreen,
        async stop() {}, destroy() {},
        currentTime: () => 0, duration: () => null, paused: () => !loads.length,
        getPlaylist: () => window.Promise.resolve([]),
        getDeviceProfile: async () => ({ Name: 'ExoPlayer Stub', MaxStreamingBitrate: 100000000, MaxStaticBitrate: 100000000,
            MusicStreamingTranscodingBitrate: 320000, DirectPlayProfiles: [{ Type: 'Video' }, { Type: 'Audio' }], CodecProfiles: [],
            SubtitleProfiles: [], TranscodingProfiles: [] })
    };
}

// audio, video: the two players. exo: the Android app's, with android (else null). all: every one of them.
// plays: the ids of the items the first two's play() was given, in order. pauses: how many times the audio player's
// pause() was called. fading: a stop is fading the song out, which until it ends is still held, and plays.
// end(): the song plays to its end.
function ownPlayers(window, deps, media, android) {
    const audio = makeHtmlAudioPlayer(window, deps), video = makeHtmlVideoPlayer(window, deps);
    const exo = android ? makeExoPlayer(window) : null;
    let stopFades = false; // whether the last stop fades: the player's _isFadingOut stays true once a stop cut a fade short
    const own = { audio, video, exo, all: [audio, video].concat(exo || []), plays: [], pauses: 0,
        get fading() { return stopFades && audio._isFadingOut; },
        end: () => media.finish(window.document.querySelector('.mediaPlayerAudio')) };
    const wrap = (player, name, before) => {
        const f = player[name];
        player[name] = function (...args) {
            before(...args);
            return f.apply(this, args);
        };
    };
    [audio, video].forEach(player => wrap(player, 'play', streamInfo => own.plays.push(streamInfo.item.Id)));
    wrap(audio, 'pause', () => { own.pauses++; });
    wrap(audio, 'stop', destroyPlayer => { stopFades = !!(destroyPlayer && audio.currentSrc()); });
    return own;
}

// One of them (the audio player by default) left current with nothing loaded, as after a song that gave way to a book.
const leftEmpty = (t, player = t.own.audio) => t.pm.getCurrentPlayer() === player && !t.pm.currentItem(player);

// The audio player has the song with this id, no stop fading it out.
const playsSong = (t, id) => t.pm.getCurrentPlayer() === t.own.audio && (t.pm.currentItem(t.own.audio) || {}).Id === id && !t.own.fading;

module.exports = { ownPlayers, leftEmpty, playsSong };
