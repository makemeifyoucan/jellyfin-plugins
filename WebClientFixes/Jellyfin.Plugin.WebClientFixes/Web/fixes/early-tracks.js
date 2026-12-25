// ================================================================== fix: early-tracks: not reported
//
// Every web player: a stream change made while a new item's first stream loads (a seek in a transcode that can't
// seek in place, a quality, audio or subtitle change) asks the server for the previous item's audio and subtitle
// tracks. changeStream builds its PlaybackInfo request from the player's audioStreamIndex and subtitleStreamIndex
// (playerData is the player itself), read once its player.getDeviceProfile call answers, and keeps them, with
// secondarySubtitleStreamIndex, as the player's tracks after. playbackManager sets them for a new item only in
// onPlaybackStarted, from the first stream's media source, whose defaults the server set to the tracks that play
// asked for (StreamBuilder takes the requested indexes, SetDeviceSpecificData copies them into the defaults): the
// item page's choice, the one remembered from the item before, or the file's. Until then they are the tracks of the
// player's previous item (none on its first), so the change asks this item for that track number: another language,
// a commentary, a subtitle burned in, or one it hasn't (the server then picks its default, losing a track chosen on
// the item page); stream-early then keeps what the change asked for. Seen live on 12.4, Delta's quality changed as it
// loaded: opened with its English track (1) picked after Alpha (track 2), the change asked for track 2 (French);
// after Alpha with subtitles on (stream 0), it asked Delta for subtitle stream 0, its video stream. (The retry after
// a failed first play isn't hit: a play that fails runs onPlaybackStarted before onPlaybackError retries.)
// Here each of Jellyfin's own players' play is wrapped as it is registered (the first item included), and its
// getDeviceProfile: the first stream of an item (a play that isn't a reload) is noted with the tracks the player had
// and its media source's, which it is given at once, as onPlaybackStarted will (only where the fix is on). A
// getDeviceProfile call with options is changeStream's (no other caller passes any), made just before it reads the
// tracks: while that first stream hasn't started (streamInfo.started), the player's tracks still those it had when
// the play began, where they differ from the stream's, are the bug, and the stream's are put on the player then.
// Only Jellyfin's own players with a media source on their stream: another plugin's player, and a player handed a
// list of items (the Android app's ExoPlayer), are left alone.
// Checking: a change while the first stream loads finding the player's tracks as they were, unlike the stream's, is
// the bug (and repaired); finding the stream's that the fix didn't put there (Jellyfin set them meanwhile) is a clean
// pass. A Jellyfin that sets them before the play tells nothing (the fix then never acts), nor one that has
// changeStream read the stream's instead (the player's tracks look like the bug; putting the stream's there is
// harmless). Watching: the bug reported, and repaired from then on.
// The tracks onPlaybackStarted gives the player for a stream's media source.
function sourceTracks(mediaSource) {
    return {
        audioStreamIndex: mediaSource.DefaultAudioStreamIndex,
        subtitleStreamIndex: mediaSource.DefaultSubtitleStreamIndex,
        secondarySubtitleStreamIndex: mediaSource.DefaultSecondarySubtitleStreamIndex
    };
}

// Undefined and null alike: neither asks for a track.
function sameTracks(a, b) {
    return STREAM_TRACKS.every(function (key) {
        return (a[key] == null ? null : a[key]) === (b[key] == null ? null : b[key]);
    });
}

// An item's first stream whose media source's tracks aren't those the player has: noted on the stream (so for as
// long as it lasts) with the player's (before) and its source's (want), which the player is given at once.
function earlyTracksPlay(streamInfo, play, player) {
    var source = streamInfo && streamInfo.mediaSource;
    if (source && typeof source === 'object' && !isReload(streamInfo)) {
        var before = streamChoices(player), want = sourceTracks(source);
        if (!sameTracks(before, want)) {
            var opening = streamInfo.__wcfTracks = { before: before, want: want, put: false, counted: false };
            if (fixing('early-tracks')) {
                putStreamChoices(player, want);
                opening.put = true;
            }
        }
    }
    return play();
}

// changeStream beginning (its getDeviceProfile call), before it reads the player's tracks.
function earlyTracksChange(player) {
    var stream = player.streamInfo, opening = stream && stream.__wcfTracks;
    if (!opening || stream.started) {
        return;
    }
    var now = streamChoices(player);
    if (!sameTracks(now, opening.want)) {
        if (!sameTracks(now, opening.before) || !bug('early-tracks', 'a change made as an item opened was about to ask for the previous item\'s tracks')) {
            return; // tracks set otherwise meanwhile (a track picked), or watching: as Jellyfin has them
        }
        putStreamChoices(player, opening.want);
        opening.put = true;
    } else if (!opening.put) {
        evidence('early-tracks', 'clean', 'Jellyfin had the new item\'s tracks on the player for a change made as it opened');
        return;
    }
    if (!opening.counted) {
        opening.counted = true;
        applied('early-tracks', 'kept a change made as an item opened from asking for the previous item\'s audio and subtitle tracks');
    }
}

function watchEarlyTracks(player) {
    if (jellyfinPlayer(player) && onPlay(player, '__wcfTracksPlay', earlyTracksPlay)) {
        beforeMethod(player, 'getDeviceProfile', function (self, args) {
            var options = args[1];
            if (options && typeof options === 'object') {
                earlyTracksChange(player);
            }
        });
    }
}

FIXES['early-tracks'] = function () {
    onEachPlayer(watchEarlyTracks);
};
