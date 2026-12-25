// ================================================================== fix: next-repeat: jellyfin-web #7246
//
// Every web player: with Repeat One on, the user's Next (the bar, the queue, the video player, a key, a headset, the
// notification, a remote control) starts the same song or video again. playbackManager's nextTrack plays the queue's
// getNextItemInfo (playbackmanager.js v12.4 3216), which for Repeat One is the entry playing (playqueuemanager.js
// 242-244), as it must be for Jellyfin's own nextTrack once an item has ended (3599), which is what repeats it. Seen
// live on 12.4 with no plugin. Android's media library ignores Repeat One for Next and Previous (Media3's
// BasePlayer.getRepeatModeForNavigation), and Feishin's Next moves on in the queue too.
// Here the queue's next entry is the one after, while a user's Next runs (usersNext). Repeat One stays on, for that
// entry. Hooked after next-twice, whose rules then see that entry as well (a Next it keeps back is counted here when
// pressed and when carried out).
// Left alone: the queue's last entry, which Next starts again as Jellyfin has it; a Next as the item ends, which
// Jellyfin's own nextTrack can still repeat (just after the end; or just before, while the Next waits for the
// connection's hourly speed test, 2645); a trailer from the web (usersNext); a SyncPlay group, another plugin's
// player, a player with a queue of its own. Up Next's Start Now (upnextdialog.js 112) is a Next too: it moves on,
// though the dialog names the episode playing.
// Not checked: a Jellyfin that has this right gives the same entry, so the fix changes nothing there until a plugin
// release retires it (FixedIn).

// The queue's entry after the one playing, as getNextItemInfo gives one, for the user's Next with Repeat One on; null
// for any other nextTrack.
function nextOnRepeat(pm, player) {
    var queue = pm._playQueueManager;
    if (!usersNext(pm, player) || queue.getRepeatMode() !== 'RepeatOne') {
        return null;
    }
    var index = queue.getCurrentPlaylistIndex() + 1, item = queue.getPlaylist()[index];
    return item ? { item: item, index: index } : null;
}

function hookNextRepeat(pm) {
    chainMethod(pm, 'nextTrack', function (method) {
        return function (player) {
            var self = this, args = arguments, next = attempt('playbackManager.nextTrack', nextOnRepeat, [pm, player]);
            if (!next) {
                return method.apply(self, args);
            }
            applied('next-repeat', 'went on to the next item with Repeat One on');
            return whileSwapped(pm._playQueueManager, 'getNextItemInfo', function () {
                return function () { return next; };
            }, function () {
                return method.apply(self, args); // it asks for the next entry before it returns (3216)
            });
        };
    });
}

FIXES['next-repeat'] = function () {
    withPlaybackManager(hookNextRepeat);
};
