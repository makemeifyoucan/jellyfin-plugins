'use strict';
// Jellyfin's own players beside DogEar's, for player.test.js and audiobooks.test.js (not a suite itself): jellyfin-web
// 12.4's audio player and video player (tools/fake-jellyfin-players.js), for the shared fake's list of players
// (tools/fake-jellyfin.js, options.players). A song that is stopped, or gives way to another player's item, fades out
// first, as in a browser: 0.6 s. In the Android app (its NativeInterface on the page) there is its video player too.
const { makeHtmlAudioPlayer, makeHtmlVideoPlayer } = require('../../../tools/fake-jellyfin-players');

// The Android app's video player, ExoPlayer (jellyfin-android v2.7.3, app/src/main/assets/native/ExoPlayerPlugin.js): it
// comes first for a video, keeps a queue of its own (getPlaylist), and triggers no event. The app plays what play() is
// given.
function makeExoPlayer(window) {
    return {
        name: 'ExoPlayer', type: 'mediaplayer', id: 'exoplayer', priority: -1, isLocalPlayer: true,
        play: () => window.Promise.resolve(), stop: () => window.Promise.resolve(), destroy() {},
        canPlayMediaType: mediaType => mediaType === 'Video',
        canPlayItem: (item, playOptions) => playOptions.fullscreen,
        getPlaylist: () => window.Promise.resolve([]),
        getDeviceProfile: () => window.Promise.resolve({ DirectPlayProfiles: [{ Type: 'Video' }, { Type: 'Audio' }] })
    };
}

// audio, video: the two players. all: these, and the Android app's. plays: the ids of the items their play() was given, in
// order (the app's player, unlike the others, never becomes current). pauses: how many times the audio player's pause()
// was called. fading: a stop is fading the song out, which until it ends is still held, and plays.
// end(): the song plays to its end.
function ownPlayers(window, deps, media) {
    const audio = makeHtmlAudioPlayer(window, deps), video = makeHtmlVideoPlayer(window, deps);
    let stopFades = false; // whether the last stop fades: the player's _isFadingOut stays true once a stop cut a fade short
    const own = { audio, video, all: [audio, video], plays: [], pauses: 0,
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
    if (window.NativeInterface) {
        const exo = makeExoPlayer(window);
        wrap(exo, 'play', options => own.plays.push(...options.items.map(item => item.Id)));
        own.all.push(exo);
    }
    wrap(audio, 'pause', () => { own.pauses++; });
    wrap(audio, 'stop', destroyPlayer => { stopFades = !!(destroyPlayer && audio.currentSrc()); });
    return own;
}

// One of them (the audio player by default) left current with nothing loaded, as after a song that gave way to a book.
const leftEmpty = (t, player = t.own.audio) => t.pm.getCurrentPlayer() === player && !t.pm.currentItem(player);

// The audio player has the song with this id, no stop fading it out.
const playsSong = (t, id) => t.pm.getCurrentPlayer() === t.own.audio && (t.pm.currentItem(t.own.audio) || {}).Id === id && !t.own.fading;

module.exports = { ownPlayers, leftEmpty, playsSong };
