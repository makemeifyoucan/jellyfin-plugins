// ================================================================== shared: where a player last was, and whether paused
//
// A change of an item's stream (quality, sound, burned-in subtitles, the retry after an error: isReload) empties the
// player: until the new stream's first part is there it is at 0:00, and paused or not as the browser has it, whatever it
// was before. So is a player whose hls.js has given up on a stream (htmlMediaHelper.js v12.4 277-292 destroys it, which
// takes the source off the element). jellyfin-web keeps neither the place nor the pause: its reports read the player
// (playbackmanager.js v12.4 2202 and 2209), and so does the next change (2272).
// Here each state playbackManager reads (getPlayerState: at every timeupdate, pause and unpause, 3762, about four a
// second while an item plays) is noted while the item is at its place there (streamLoaded), on the notes of that play
// of the item (placeNotes). A seek moves the place at once (noteSeek). While the player isn't at its place, the notes
// say where the item is and whether it is paused (placeOf): loading-place reports it, stream-position has the player
// answer it, stream-stop stops there, and early-pause has a change's stream come paused by it.

// The players whose code says 'playing' (jellyfin-web's and Jellyfin Desktop's mpv ones).
var LOADING_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'mpvaudioplayer', 'mpvvideoplayer'];
var POSITION_NEAR = 100000000; // 10 s: a time read this near a place is it
var SOUGHT_NEAR = 20000000; // 2 s: for a time from before the last seek
var SEEK_ANSWERED = 30000; // a seek's own stream not here by then: the one playing counts again
var placesFollowed = false;
var onStateRead = null; // onStateRead(state, player, away, args, current): loading-place's look at each state
var onStartedElsewhere = null; // onStartedElsewhere(player, read): stream-position's, for a stream first at its place
var handedFns = []; // fn(stream, player) as a player is handed a stream
var readingOwn = false; // the player's own time is asked for, not stream-position's answer

function loadingPlayer(player) {
    return !!player && LOADING_PLAYERS.indexOf(player.id) >= 0;
}

// The notes of the play a player holding a stream is at. They are the stream's, and a change's stream gets those of the
// one before (handedOver): a play kept from starting (next-stop, skipped-load, stream-stop) has its own, and the stream
// put back on the player still has its.
// - item; openings: its playOptions, noted now: a new press of Resume gives the item its own while this one plays (2353);
// - stream: the one last noted at its place, none before; ticks: the place, noted there or sought to; paused;
// - sought: the ticks of the last seek, Jellyfin's or by the browser's own controls (noteSeeking), or of the place where
//   Jellyfin was seen to read another (stream-position);
// - asked, askedAt: the ticks of a seek that asked the server for a stream of its own, still to come, and when;
// - sent: the stream about to be sent to the item's place (stream-position);
// - loading-place's: played, once the player has said 'playing' for the item; atZero, once a report may have taken its
//   place to 0:00.
function placeNotes(player) {
    var stream = player.streamInfo;
    player.__wcfNotes = stream.__wcfNotes = stream.__wcfNotes || newNotes(stream);
    return player.__wcfNotes;
}

function newNotes(stream) {
    return { item: stream.item, openings: [(stream.item || {}).playOptions] };
}

// Those of an item that is known to be paused or not, in this stream or one before; else null.
function lastOf(player) {
    var notes = player.streamInfo ? placeNotes(player) : null;
    return notes && notes.paused !== undefined ? notes : null;
}

// read(player), by the player's own time.
function readOwn(read, player) {
    readingOwn = true;
    try {
        return read(player);
    } finally {
        readingOwn = false;
    }
}

// Where a player holding a stream is by its time, as playbackManager's getCurrentTicks reads it (2272). 0 for one torn
// down.
function timeTicks(player) {
    return Math.floor(10000 * (Number(player.currentTime()) || 0)) + (player.streamInfo.transcodingOffsetTicks || 0);
}

// The element's time of a player whose stream has the player, so that its pause is the item's own; else -1:
// - the stream has started (a change's is marked so once its play is answered, 1815; before that the element can hold
//   the old one still, with the new one's offset), and isn't about to be sent elsewhere, nor to give way to one a seek
//   asked for (noteSeek);
// - the element of one of jellyfin-web's players has something of it, no error, and no seek under way: not one a Pause
//   made Jellyfin take for started, nor one whose file was refused, which Chromium pauses, nor one that waits for the
//   part sought to, whose player gives the old time until then (htmlVideoPlayer/plugin.js v12.4 1987-2000).
function heldTime(player) {
    var stream = player.streamInfo, notes = placeNotes(player), el = null;
    if (!stream.started || notes.sent === stream || (notes.asked !== undefined && Date.now() - notes.askedAt < SEEK_ANSWERED)) {
        return -1;
    }
    if (webPlayer(player)) {
        el = player._mediaElement || loadElement(player); // the audio player's own, spared a search of the page
        if (!el || !el.readyState || el.error || el.seeking) {
            return -1;
        }
    }
    return Number((el || { currentTime: player.currentTime() }).currentTime) || 0;
}

// Whether the item of a player holding a stream is at its place there, so that the player's time is its own, too: above
// 0, or at its beginning: at 0, knowing how long the item is. Not a stream that hasn't been above 0 yet and is still to
// go to its place: a change's, or one asked to start further on, which jellyfin-web sends there once it plays
// (htmlMediaHelper.js 135), long after when the browser refused to start it.
function streamLoaded(player) {
    var stream = player.streamInfo, time = heldTime(player);
    return time > 0 || (!time && (placeNotes(player).stream === stream || !(isReload(stream) || startOf(stream))) && !!player.duration());
}

// Where a stream was asked to start.
function startOf(stream) {
    return stream.playerStartPositionTicks || stream.transcodingOffsetTicks || 0;
}

// Where the item of a player that isn't at its place is: where it last was, or was sought to since, else where its first
// stream is to start.
function placeOf(player) {
    var ticks = placeNotes(player).ticks;
    return ticks === undefined ? startOf(player.streamInfo) : ticks;
}

// Whether a time read of a player's item, a new stream's start or where it is, was read before the last seek: it is
// short of where that went, or ahead of where the item is by now. Any other behind the item's place is let be, however
// slow the server: the item played on since it was read.
function farFromPlace(player, ticks) {
    var notes = placeNotes(player);
    return notes.sought !== undefined && (ticks > notes.ticks + SOUGHT_NEAR || ticks < Math.min(notes.sought, notes.ticks) - SOUGHT_NEAR);
}

// A player's play, before any fix's: a change's stream goes on with the notes of the play it changes; the one a seek
// asked for, known by its start, is at that place. So does the same item picked twice before either loads: Jellyfin's
// late start of the first makes that stream the player's again (3370), the second's playing.
function handedOver(stream, play, player) {
    var notes = player.__wcfNotes;
    // By its Id: each pick fetches the item anew.
    var same = !!notes && !!stream.item && (notes.item === stream.item || (!!streamItem(notes) && streamItem(notes) === streamItem(stream)));
    if (same && isReload(stream)) {
        if (startOf(stream) === notes.asked) {
            notes.ticks = withinItem(stream, notes.asked);
            notes.asked = undefined;
        }
    } else {
        if (same && !notes.played && notes.ticks === undefined) {
            notes.openings.push(stream.item.playOptions);
            notes.paused = undefined; // a new pick's own
        } else {
            notes = newNotes(stream);
        }
        letPlaceGo(player);
    }
    stream.__wcfNotes = player.__wcfNotes = notes;
    handedFns.forEach(function (fn) {
        fn(stream, player);
    });
    return play();
}

// Another item's stream handed to a player whose element is empty: a time given to that element (a seek made while
// nothing was loaded, server-wait's reportRefusal) isn't that item's to start from. Chromium starts there whatever
// loads next, over a start in its address too.
function letPlaceGo(player) {
    var el = webPlayer(player) && (repairing('stream-position') || repairing('server-wait')) && loadElement(player);
    if (el && !el.readyState && el.currentTime) {
        el.currentTime = 0;
    }
}

// A state read from player: noted if its item is at its place. Answers whether it isn't, and was before, or has played.
// A stream that has ended is left out: Jellyfin reads it again as the next item is picked, the player emptied.
function noteRead(play, player) {
    if (!play || !loadingPlayer(player) || !player.streamInfo || streamEnded(player)) {
        return false;
    }
    var stream = player.streamInfo, notes = placeNotes(player);
    if (!streamLoaded(player)) {
        if (notes.paused === undefined && !isReload(stream) && !heldTime(player) && player.duration()) {
            notes.paused = play.IsPaused; // the browser refused to start it, short of its place
        }
        return !!(notes.stream || notes.played);
    }
    if (notes.stream !== stream) {
        // Its start tells, too: one that started right may have played on before it is first read, in a background tab.
        var sent = farFromPlace(player, play.PositionTicks) && farFromPlace(player, startOf(stream)) &&
            !!onStartedElsewhere && onStartedElsewhere(player, play.PositionTicks);
        notes.stream = stream;
        if (sent) {
            notes.sent = stream;
            return true;
        }
    }
    notes.ticks = play.PositionTicks;
    notes.paused = play.IsPaused;
    return false;
}

// ticks, no further than the end of what a stream plays: the element stops there. That is the version's length, not the
// item's own, which is its main version's.
function withinItem(stream, ticks) {
    return Math.min(ticks, (stream.mediaSource || {}).RunTimeTicks || (stream.item || {}).RunTimeTicks || ticks);
}

// playbackManager.seek(ticks, player), done: every seek (seekPercent, seekRelative, the OSD's slider) goes through it.
// One the player can't make itself (canPlayerSeek, 1691) asks the server for a stream from there, the old one playing
// on until it comes.
function noteSeek(player, ticks) {
    if (loadingPlayer(player) && player.streamInfo) {
        var notes = placeNotes(player);
        notes.ticks = notes.sought = withinItem(player.streamInfo, ticks);
        notes.asked = /\.m3u8/i.test(player.streamInfo.url) || !player.seekable || player.seekable() ? undefined : ticks;
        notes.askedAt = Date.now();
    }
}

// An element of the page seeks. By the browser's own controls (an iPhone's full screen, picture in picture) no
// playbackManager.seek says so. Jellyfin's own seeks come here too, at the place already noted. Not while a stream goes
// to its start: it hasn't been at its place yet.
function noteSeeking(e) {
    var player = foundPm && currentPlayer(foundPm), stream = webPlayer(player) && player.streamInfo, notes = stream && placeNotes(player);
    if (notes && notes.stream === stream && notes.sent !== stream && e.target === loadElement(player)) {
        notes.ticks = notes.sought = Math.floor(e.target.currentTime * 10000000) + (stream.transcodingOffsetTicks || 0);
    }
}

// Called as each fix that reads a place starts.
function followPlaces() {
    if (placesFollowed) {
        return;
    }
    placesFollowed = true;
    document.addEventListener('seeking', noteSeeking, true);
    withPlaybackManager(function (pm) {
        afterMethod(pm, 'getPlayerState', null, function (self, args, state) {
            var current = currentPlayer(pm), player = args[0] || current, away = noteRead(state && state.PlayState, player);
            if (onStateRead) {
                onStateRead(state, player, away, args, current);
            }
        }, 'playbackManager.getPlayerState');
        afterMethod(pm, 'seek', null, function (self, args) {
            noteSeek(args[1] || currentPlayer(pm), Math.max(0, parseInt(args[0], 10) || 0)); // as changeStream reads them
        }, 'playbackManager.seek');
    });
    onEachPlayer(function (player) {
        if (loadingPlayer(player)) {
            onPlay(player, '__wcfHanded', handedOver, true);
        }
    });
}
