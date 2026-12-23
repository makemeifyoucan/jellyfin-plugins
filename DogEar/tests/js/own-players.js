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
    const own = { audio, video, plays: [], pauses: 0, fading: false,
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
    // A stop cuts a fade short, whose promise then never settles; one with no fade is over at once.
    const stop = audio.stop;
    let stops = 0;
    audio.stop = function (destroyPlayer) {
        const n = ++stops;
        own.fading = !!(destroyPlayer && audio.currentSrc());
        const stopped = stop.apply(this, arguments);
        stopped.then(() => {
            if (n === stops) {
                own.fading = false;
            }
        });
        return stopped;
    };
    return own;
}

// One of them (the audio player by default) left current with nothing loaded, as after a song that gave way to a book.
const leftEmpty = (t, player = t.own.audio) => t.pm.getCurrentPlayer() === player && !t.pm.currentItem(player);

module.exports = { ownPlayers, leftEmpty };
