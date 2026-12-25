// ================================================================== fix: episode-end: jellyfin-desktop #634
//
// Jellyfin Desktop (formerly Jellyfin Media Player) with its own player (mpv): with "Play next episode
// automatically" off, an episode that ends with the next one queued leaves its player behind. The video page stays
// on a black screen, and after Back the player's black container and the scroll bar it hid (body.hide-scroll) stay,
// until something else plays. playbackManager's onPlaybackStopped destroys an ended player only when nothing is to
// play next; with a next video queued it keeps the player for nextTrack(), which it calls only with autoplay on,
// and the video page stays open (it goes back only when the next item isn't a video). As that page closes, its
// onViewHideStopPlayback stops the player (playbackManager.stop, whose stop event has playbackManager destroy and
// drop it) only if playbackManager.isPlayingVideo(), which goes by the player's currentSrc(). jellyfin-web's own
// html player keeps that in a private field its end handler never clears (htmlMediaHelper's onEndedInternal clears
// _currentSrc), so in browsers it still counts as playing and is stopped then; the app's mpv player empties
// currentSrc() as it ends, so nothing stops it.
// Here, when the video page starts closing (its viewbeforehide, heard on the document ahead of the page's own
// handler) after such an end, the player is looked at once jellyfin-web has had its turn: still playbackManager's
// current player on the ended episode, it gets the call the page makes for a video that plays,
// playbackManager.stop(player). Not when jellyfin-web's own test sees it playing (it stops it itself then: its html
// player), nor once something started playing, or the next or previous item was asked for (nextTrack,
// previousTrack: the up-next prompt, the page's buttons, autoplay, when playbackManager has one to play), which may
// still be on its way. The page staying
// open at the end is left as Jellyfin has it (its Next button still plays the next episode there). Only in the
// desktop app (window.jmpInfo, set by its script as each page is created, ahead of this one), and only for
// Jellyfin's own video players there (its mpv player, jellyfin-web's html one): another plugin's player is that
// plugin's to stop.
// Checking: the video page closing after such an end, with jellyfin-web's own test missing the ended player (or the
// player let go already), is the situation; the player let go with nothing of it left (no .videoPlayerContainer, no
// hide-scroll) is a clean pass, still current on the ended episode is the bug. jellyfin-web's html player (mpv
// turned off in the app) passes that test and is stopped by jellyfin-web, which says nothing about this bug; the
// app's mpv player passing it (keeping its currentSrc at the end, as the html player does) is the app without the
// bug, a clean pass once jellyfin-web has let it go.
// Watching (off): the leftover is reported, and stopped.
// { pm, player, id }: an episode that ended with the next video queued, until the next start, stop, Next or Previous
var endedEpisode = null;
var MPV_PLAYER = 'mpvvideoplayer'; // the app's player (its mpvVideoPlayer.js)
var EPISODE_PLAYERS = [MPV_PLAYER, 'htmlvideoplayer']; // Jellyfin's own video players in the desktop app

// Jellyfin Desktop: its script, run as each page is created (ahead of this one), sets window.jmpInfo.
function desktopApp() {
    return !!window.jmpInfo;
}

function currentId(pm, player) {
    var item = typeof pm.currentItem === 'function' ? pm.currentItem(player) : null;
    return item ? idOf(item.Id) : '';
}

// What a video player left on the page: its container, the scroll bar it hid.
function playerLeftovers() {
    var left = [];
    if (document.querySelector('.videoPlayerContainer')) {
        left.push('its container');
    }
    if (document.body && document.body.classList.contains('hide-scroll')) {
        left.push('hide-scroll');
    }
    return left;
}

// playbackManager's stop: one of Jellyfin's video players' that names a next video notes the episode; any other
// forgets it.
function onEpisodeStop(pm, info) {
    var player = info && info.player, item = info && info.state && info.state.NowPlayingItem;
    var ours = jellyfinPlayer(player) && EPISODE_PLAYERS.indexOf(player.id) >= 0;
    endedEpisode = ours && info.nextItem && info.nextMediaType === 'Video' && item
        ? { pm: pm, player: player, id: idOf(item.Id) } : null;
}

// Whether playbackManager's nextTrack or previousTrack plays another item, as they work it out (Previous on the
// first item does nothing); where that can't be told, that it does.
function playsAnother(pm, name, player) {
    try {
        if (name === 'previousTrack') {
            return typeof pm.getCurrentPlaylistIndex !== 'function' || pm.getCurrentPlaylistIndex(player) > 0;
        }
        var queue = pm._playQueueManager;
        return !queue || typeof queue.getNextItemInfo !== 'function' || !!queue.getNextItemInfo();
    } catch (e) {
        return true;
    }
}

// The video page starting to close (onVideoPageClosing: ahead of the page's own handler).
function episodePageClosing() {
    var ended = endedEpisode;
    if (!ended) {
        return;
    }
    var seenPlaying = false;
    try {
        var current = ended.pm.getCurrentPlayer();
        seenPlaying = current === ended.player && ended.pm.isPlayingVideo();
        if (seenPlaying ? ended.player.id !== MPV_PLAYER : current && current !== ended.player) {
            return; // jellyfin-web sees it playing and stops it itself (its html player), or another player is on
        }
    } catch (e2) {
        return;
    }
    setTimeout(function () { // after jellyfin-web's own handlers
        judgeEpisodeEnd(ended, seenPlaying);
    }, 0);
}

// seenPlaying: jellyfin-web's own test saw the app's mpv player playing, so stopped it itself: only a clean pass to tell.
function judgeEpisodeEnd(ended, seenPlaying) {
    if (endedEpisode === ended) {
        endedEpisode = null;
    }
    var pm = ended.pm, player = ended.player;
    try {
        var current = pm.getCurrentPlayer();
        if (current !== player) {
            if (!current && !playerLeftovers().length) {
                evidence('episode-end', 'clean', 'Jellyfin let go of an ended episode\'s player as the video page closed');
            }
            return;
        }
        if (seenPlaying || currentId(pm, player) !== ended.id) {
            return; // something else on it by now
        }
    } catch (e) {
        return;
    }
    var left = playerLeftovers();
    if (!bug('episode-end', 'an ended episode\'s player stayed current after the video page closed' +
        (left.length ? ' (' + left.join(', ') + ' left)' : '')) || typeof pm.stop !== 'function') {
        return;
    }
    try {
        ignoreFailure(pm.stop(player));
    } catch (e) {
        say('episode-end: ' + message(e));
    }
    applied('episode-end', 'stopped the player an ended episode left behind after the video page closed' +
        (pm.getCurrentPlayer() === player ? ' (it stayed current)' : ''));
}

FIXES['episode-end'] = function () {
    if (!desktopApp()) {
        return; // jellyfin-web's own html player is stopped as the page closes
    }
    withPlaybackManager(function (pm) {
        onPlaybackEvent(pm, 'playbackstop', function (e, info) { onEpisodeStop(pm, info); });
        onPlaybackEvent(pm, 'playbackstart', function () { endedEpisode = null; });
        // instance methods, which playbackManager's own autoplay calls through `self` too
        ['nextTrack', 'previousTrack'].forEach(function (name) {
            beforeMethod(pm, name, function (self, args) {
                if (endedEpisode && playsAnother(pm, name, args[0])) {
                    endedEpisode = null;
                }
            });
        });
    });
    onVideoPageClosing(episodePageClosing);
};
