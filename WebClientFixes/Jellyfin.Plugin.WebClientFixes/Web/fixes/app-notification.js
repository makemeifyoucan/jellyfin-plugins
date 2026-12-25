// ================================================================== fix: app-notification: not reported
//
// The Android app: the media notification's progress bar, for audio played in the page, runs at 1x whatever the
// playback speed (a book at 1.5x drifts behind, and ends past the end), and stays where it was after a seek made in
// the page. jellyfin-web fills it through NativeShell.updateMediaSession (mediaSessionSubscriber.ts) with the
// position and length and no speed, and only at its playback events (a start, pause, unpause); the app
// (RemotePlayerService) moves the bar on at 1x from the last position it was sent, takes a new length only with a new
// itemId, and seeks from the bar with playbackManager.seekMs(<ms>) (WebappFunctionChannel.seekTo). Here, for
// jellyfin-web's own local audio: at a speed other than 1x the notification gets the position and length in
// listening time (divided by the speed) under the item's id with the speed after it ('<id>@1.5'), so its bar keeps up
// and ends with the item, and a seek from it (seekMs with the time alone) is multiplied back; and after a seek or a
// speed change in the page (the audio element's seeked and ratechange) the notification gets the position again.
// Only while playbackManager's current player, the one mediaSessionSubscriber reports, is jellyfin-web's audio player
// (htmlAudioPlayer), whose element's speed this reads: that element keeps the speed of the music it played last, so
// what another player sends (another plugin's local player, under the item's id or an id of its own such as
// '<id>@<speed>' or '<id>#<chapter>@<speed>'; a remote player's) is passed on as it is, and while that shows nothing
// is sent again here and seeks from the bar are left as they are. Hooked as the app sets NativeShell (nativeshell.js),
// so this sits behind any other plugin's hook of it. A speed jellyfin-web might send someday (playbackRate) is
// taken out: the app copies a fixed list of keys (NativeInterface.kt updateMediaSession) and sets 1x itself
// (MediaExtensions.kt), and an app that read it would apply it to figures already in listening time.
// Not checked: jellyfin-web sending a speed wouldn't show that the app uses it, and an app that does would show
// nothing here. It stays on through upgrades until it's switched off, or a plugin release retires it, once both
// jellyfin-web and the app handle the speed.
var notifyShown = null; // jellyfin-web's last data for the notification, while the notification shows it
var notifyRate = 1;     // the speed the notification was last sent at (while it shows jellyfin-web's data)

// Whether playbackManager's current player is jellyfin-web's own audio player.
function audioPlayerCurrent() {
    var player = foundPm && foundPm.getCurrentPlayer();
    return jellyfinPlayer(player) && player.id === 'htmlaudioplayer';
}

// The speed jellyfin-web's audio player plays at (htmlAudioPlayer's element).
function audioRate() {
    var a = document.querySelector('audio.mediaPlayerAudio'), r = a && a.playbackRate;
    return typeof r === 'number' && r > 0 && isFinite(r) ? r : 1;
}

// jellyfin-web's data for the notification at the speed its audio plays: in listening time, without a speed of its own.
function atSpeed(info) {
    var r = repairing('app-notification') ? audioRate() : 1;
    if (r !== 1 && (r !== notifyRate || !notifyShown || notifyShown.itemId !== info.itemId)) {
        applied('app-notification', 'sent the notification ' + (info.title || 'the item') + ' at ' + r + 'x');
    }
    notifyRate = r;
    if (r === 1) {
        return info;
    }
    var sent = copyOf(info, { itemId: info.itemId + '@' + r, position: Math.round((info.position || 0) / r), duration: Math.round((info.duration || 0) / r) });
    delete sent.playbackRate;
    return sent;
}

// The app's notification (NativeShell), and the position sent to it again after a seek or a speed change in the
// page, once for the events of one change, after jellyfin-web's own handlers.
function hookAppNotification(shell) {
    var send = shell && shell.updateMediaSession, queued = false;
    if (typeof send !== 'function') {
        return;
    }
    shell.updateMediaSession = keepMarks(function (info) {
        var ours = !!info && typeof info === 'object' && info.isLocalPlayer && /^[0-9a-f]{32}$/i.test(info.itemId) && audioPlayerCurrent();
        if (!ours) {
            notifyShown = null; // another plugin's player, or a remote one
            return send.apply(shell, arguments);
        }
        var sent = atSpeed(info);
        notifyShown = info;
        return send.call(shell, sent);
    }, send);
    afterMethod(shell, 'hideMediaSession', null, function () {
        notifyShown = null;
    });
    var again = function (e) {
        var a = e.target;
        if (queued || !notifyShown || !foundPm || !jellyfinMedia(a) || a.tagName !== 'AUDIO' || !repairing('app-notification')) {
            return;
        }
        queued = true;
        setTimeout(function () {
            queued = false;
            var info = notifyShown;
            var at = info && audioPlayerCurrent() && readPosition(foundPm, foundPm.getCurrentPlayer());
            if (!at || at.item !== info.itemId) {
                return;
            }
            notifyShown = copyOf(info, { action: 'timeupdate', position: Math.round(at.ticks / 10000), isPaused: at.paused });
            send.call(shell, atSpeed(notifyShown));
        }, 0);
    };
    document.addEventListener('seeked', again, true);
    document.addEventListener('ratechange', again, true);
}

// The notification's seek bar (seekMs with the time alone): from the listening time it was sent in to the item's,
// while jellyfin-web's audio player is the current player. Another plugin's wrapper of seekMs, made before this one
// or after it, is called as it was.
function hookNotificationSeeks(pm) {
    chainMethod(pm, 'seekMs', function (seekMs) {
        return function (ms) {
            if (arguments.length === 1 && typeof ms === 'number' && notifyShown && notifyRate !== 1 && audioPlayerCurrent()) {
                return seekMs.call(pm, Math.round(ms * notifyRate));
            }
            return seekMs.apply(pm, arguments);
        };
    });
}

FIXES['app-notification'] = function () {
    if (!androidApp()) {
        return;
    }
    whenSet('NativeShell', hookAppNotification);
    withPlaybackManager(hookNotificationSeeks);
};

// ################################################################## fixes for phones
