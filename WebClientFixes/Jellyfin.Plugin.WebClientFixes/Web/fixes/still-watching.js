// ================================================================== fix: still-watching: jellyfin-web #8492
//
// Every web client with the Still Watching Prompt on (Settings › Playback; off by default, kept per device): "Are you
// still watching?" comes up right after the user chose the next episode themselves (Next on the player or the
// now-playing bar, Shift+N, a media key or headset, the Android app's notification, Up Next's Start Now, Previous,
// a remote control). The Still Watching plugin (plugins/stillWatching/plugin.ts, a preplay interceptor) starts its
// session over only for a play's first item (isFirstItem) or once the question is answered; when the session has
// lasted the set time and the set number of episodes has played or the user has been idle that long (by default
// 90 min and 3), it asks before every episode. playbackManager's nextTrack and previousTrack call playInternal with the previous media source, so
// isFirstItem is false (`playOptions.isFirstItem || !prevSource`) for the user's Next as for the automatic advance
// at an episode's end, which is the same nextTrack: the plugin can't tell them apart. A pick from the queue
// (setCurrentPlaylistItem) passes no source, so it starts a session already.
// Here the automatic advance is marked where playbackManager starts it, and any other episode reaching the plugin
// as a play that isn't a first item is the user's: the plugin gets it as a first item, so it starts its session over
// there, as when the question is answered, and doesn't ask. Episodes that play on by themselves are counted and
// asked about as before.
// Not checked: with the fix on, Jellyfin's decision is never seen (the plugin makes it inside its intercept, on an
// episode the user chose that reaches it as a new start); with it off, only the question showing would tell.
var STILL_WATCHING_KEY = '-stillWatchingPrompt'; // the end of userSettings' '<user id>-stillWatchingPrompt'

// Whether the prompt is on for the user (userSettings.stillWatchingPrompt: missing or 'disabled' when it's off).
function stillWatchingOn() {
    var value = userSetting(STILL_WATCHING_KEY);
    return !!value && value !== 'disabled';
}

// The episode playbackManager is about to play by itself, from one of its stops to the next. Its only automatic next
// episode is onPlaybackStopped's: when a player's item ends with another queued, its 'playbackstop' names that one
// as its state's NextItem; then, once it has the signed-in user (ApiClient keeps it once fetched), it calls
// nextTrack, for a video only if the user has "Play next episode automatically" on (EnableNextEpisodeAutoPlay).
// With that off the mark goes, and a Next pressed on the ended episode's page is the user's. Its other stops name
// none: the user's Stop, an error, and the stop of what a new play replaces (onPlaybackChanging, sent once the new
// item has been through the interceptors, naming it as nextItem only). mediaSegmentManager's skip to the next item,
// for a segment set to Skip that has no end, would be automatic too but never comes: the server's segments always
// end (EndTicks, never below StartTicks), and one ending at 0 is never the current one.
var autoNext = null;

// A playbackstop listener: its failure listed by onPlaybackEvent.
function markAutoNext(e, info) {
    autoNext = null;
    var next = info && info.state && info.state.NextItem;
    if (next && next.Type === 'Episode' && repairing('still-watching') && stillWatchingOn()) {
        autoNext = next.Id;
        try {
            window.ApiClient.getCurrentUser().then(function (user) {
                var config = user && user.Configuration;
                if (config && !config.EnableNextEpisodeAutoPlay && autoNext === next.Id) {
                    autoNext = null;
                }
            }, noop);
        } catch (x) {
            hookFailed('the user at a stop', x); // a step the fix takes: the mark kept
        }
    }
}

// Whether the plugin is about to judge an episode the user chose: a play that isn't a first item (nextTrack,
// previousTrack), other than the one playbackManager plays by itself. Only once playbackManager's stops are heard
// (foundPm), while the prompt is on for the user, and for episodes, the only items the plugin asks about.
function userChose(options) {
    var item = options && options.item;
    return repairing('still-watching') && !!foundPm && !!item && item.Type === 'Episode' && !options.isFirstItem &&
        item.Id !== autoNext && stillWatchingOn();
}

// What the plugin had counted since its session began, for the log (its own fields; nothing where they differ).
function sessionSoFar(plugin) {
    var played = plugin.playedItems && plugin.playedItems.size, since = plugin.sessionStartTime;
    if (typeof played !== 'number' || !since || typeof since.getTime !== 'function') {
        return '';
    }
    return ' (it had counted ' + played + ' episode' + (played === 1 ? '' : 's') + ' in ' + Math.round((Date.now() - since.getTime()) / 60000) + ' min)';
}

// The plugin's intercept, wrapped on the instance pluginManager registered: an episode the user chose gets a copy of
// the options with isFirstItem true (Jellyfin's play options and the other interceptors keep false). Nothing of
// playbackManager is wrapped and no item's playOptions changed: SyncPlay's swaps of nextTrack are left alone (its
// plays are first items), and a cast or the Android app's own player plays on from its own queue, without the plugin.
function hookStillWatching(plugin) {
    var intercept = plugin.intercept;
    if (typeof intercept !== 'function' || intercept.__wcfStillWatching) {
        return;
    }
    var wrapped = function (options) {
        var copy = null;
        try {
            if (userChose(options)) {
                var told = 'started Still Watching\'s count over at an episode the user chose, instead of asking' + sessionSoFar(plugin);
                var made = copyOf(options, { isFirstItem: true });
                applied('still-watching', told);
                copy = made; // only once counted: failing before, the play as Jellyfin sends it
            }
        } catch (e) {
            hookFailed('Still Watching', e); // as Jellyfin has it
        }
        return copy ? intercept.call(this, copy) : intercept.apply(this, arguments);
    };
    wrapped.__wcfStillWatching = true;
    plugin.intercept = keepMarks(wrapped, intercept);
    W.found.stillWatching = true;
}

FIXES['still-watching'] = function () {
    withPlaybackManager(function (pm) {
        onPlaybackEvent(pm, 'playbackstop', markAutoNext);
    });
    // the plugin as pluginManager registers it (jellyfin-web sets window.Events before it loads its plugins)
    onTrigger('registered', function (obj, args, dispatch) {
        var plugin = args && args[0];
        if (plugin && plugin.id === 'still-watching') { // the plugin's id (plugins/stillWatching/constants.ts)
            hookStillWatching(plugin);
        }
        return dispatch();
    });
};
