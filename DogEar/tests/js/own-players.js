'use strict';
// Jellyfin's own players beside DogEar's, for player.test.js and audiobooks.test.js (not a suite itself): jellyfin-web
// 12.4's audio player and video player (tools/fake-jellyfin-players.js), for the shared fake's list of players
// (tools/fake-jellyfin.js, options.players). A song that is stopped, or gives way to another player's item, fades out
// first, as in a browser: 0.6 s.
const { makeHtmlAudioPlayer, makeHtmlVideoPlayer } = require('../../../tools/fake-jellyfin-players');

// audio, video: the two players. plays: the ids of the items their play() was given, in order. pauses: how many times the
// audio player's pause() was called. fading: a stop is fading the song out, which until it ends is still held, and plays.
// end(): the song plays to its end.
function ownPlayers(window, deps, media) {
    const audio = makeHtmlAudioPlayer(window, deps), video = makeHtmlVideoPlayer(window, deps);
    let stopFades = false; // whether the last stop fades: the player's _isFadingOut stays true once a stop cut a fade short
    const own = { audio, video, plays: [], pauses: 0,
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
