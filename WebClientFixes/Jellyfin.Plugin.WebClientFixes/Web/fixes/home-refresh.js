// ================================================================== fix: home-refresh: jellyfin-android #822
//
// Android app, with its own video player (the default "integrated" ExoPlayer): after watching, the home screen's
// Continue Watching and Next Up still show what they showed before, until you change page and come back. Those rows
// reload when playbackManager announces "playbackstop" for a video (emby-itemscontainer, data-monitor
// "videoplayback"), but the app's player manages its own playlist and would only produce that by sending
// "itemstopped", which it never does: it reports to the server, not the page. Here, once you're back from the
// app's player (the first touch or key press on the page, or the page getting focus back: none of those reach the
// page while the player covers it), playbackManager's "playbackstop" for that video is sent as Jellyfin would
// have sent it, so the rows (and the Movies and TV pages) refresh as they do after the web player.
// Checking: Jellyfin announcing the stop by itself before you're back is a clean pass; not announcing it is the bug
// (and it is announced, as the fix always does). Watching (off): no announcement is reported, and the fix is back on.
var nativePlay = null;

function hookAppPlayer(player) {
    onPlay(player, '__wcfHomeRefresh', function (options, play) {
        var items = options && options.items, item = items && items[(options.startIndex || 0)] || (items && items[0]);
        if (item && item.MediaType === 'Video') {
            startNativeWatch(player, item);
        }
        return play();
    });
}

function startNativeWatch(player, item) {
    var pm = player.playbackManager;
    nativePlay = { player: player, item: item, at: Date.now(), heard: false };
    awaitReturn(true);
    if (pm && !pm.__wcfHomeHeard) {
        pm.__wcfHomeHeard = true;
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            var w = nativePlay;
            if (w && info && info.state && info.state.NowPlayingItem && info.state.NowPlayingItem.Id === w.item.Id) {
                w.heard = true; // Jellyfin announced it (or this fix did)
            }
        });
    }
}

// The signs of being back on the page are listened for only while a video is out in the app's player (a listener
// added again is added once).
function awaitReturn(listen) {
    var how = listen ? 'addEventListener' : 'removeEventListener';
    document[how]('pointerdown', backFromAppPlayer, true);
    document[how]('keydown', backFromAppPlayer, true);
    document[how]('visibilitychange', backFromAppPlayer);
    window[how]('focus', backFromAppPlayer);
}

function backFromAppPlayer() {
    var w = nativePlay;
    if (!w || Date.now() - w.at < 3000 || document.hidden) {
        return; // still starting (the app's player takes over the screen in this time)
    }
    nativePlay = null;
    awaitReturn(false);
    if (w.heard) {
        evidence('home-refresh', 'clean', 'Jellyfin announced the end of a video in the app\'s player by itself');
        return;
    }
    var pm = w.player.playbackManager, ev = window.Events;
    if (!bug('home-refresh', 'the end of a video in the app\'s player went unannounced') || !pm || !ev || typeof ev.trigger !== 'function') {
        return;
    }
    // What playbackManager sends when a player that manages its own playlist stops (onPlaybackStoppedFromSelfManagingPlayer).
    var state = { NowPlayingItem: w.item, PlayState: {}, NextMediaType: null };
    try {
        ev.trigger(pm, 'playbackstop', [{ player: w.player, state: state, nextItem: null, nextMediaType: null }]);
    } catch (e) { /* a listener failed: as with Jellyfin's own announcement */ }
    applied('home-refresh', 'announced the end of "' + String(w.item.Name || w.item.Id || 'a video').slice(0, 60) + '" after the app\'s player, so the home screen refreshes');
}

FIXES['home-refresh'] = function () {
    if (androidApp()) {
        whenSet('ExoPlayer', hookAppPlayer); // the app's ExoPlayerPlugin sets window.ExoPlayer as it is made
    }
};
