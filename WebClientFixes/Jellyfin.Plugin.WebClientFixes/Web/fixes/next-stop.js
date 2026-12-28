/*
 * The fix next-stop, in parts:
 *   next-stop: what it fixes, and its state
 *   the gap, the move and the players: when a Stop counts as pressed while the next item is coming
 *   a Stop in a gap or a move: whose it is, and whether to hold it
 *   a Stop before a first start, and what any Stop does by the plays' numbers: every play asked for before it goes no
 *     further
 *   the Stop carried out
 *   the next item's plays: refused or withheld after a Stop
 *   a load a stop ended
 *   the hooks
 */
// ================================================================== fix: next-stop: not reported
//
// Every web player: Stop pressed while playbackManager moves on to the next item in the queue (a song, a chapter or
// an episode ending with another after it, or once Next or another item picked has stopped the one playing) is
// lost, and the next item plays. At an item's end onPlaybackStopped fires playbackstop naming the next item, keeps
// the player as the current one and the queue as it is, and plays the next item a moment later: getCurrentUser, then
// nextTrack, whose playInternal fetches the item and its PlaybackInfo (a moment on a slow network) before
// player.play. A Stop meanwhile (playbackManager.stop) reaches a player that holds nothing: jellyfin-web's audio
// player does nothing without a source (htmlMediaHelper's onEndedInternal cleared it at the end), nor does the video
// player once onPlaybackChanging has torn it down for a song next. So no 'stopped': no playbackstop without a next
// item, the queue kept, and the next item plays as if Stop hadn't been pressed. Where the stop does reach Jellyfin
// (the video player fires 'stopped' empty too), the queue is cleared, but a next item whose play is under way plays
// all the same; and a Stop while that play loads (the audio player's HEAD probe holds back its source) is lost, or,
// where Jellyfin stops, answered by onPlaybackStarted once the aborted play settles: playbackManager and the server
// then have the item playing, after the stop, with nothing loaded. Seen live on 12.4: songs, episodes, a video then
// a song.
var gap = null; // the gap a Stop counts in: { item, stopped, player, empty, heard, picked, ... }
var heldGap = null; // the last gap a Stop came in, its next item's play still to be refused, or (underWay) withheld
var move = null; // Next, Previous or a pick under way from an item playing, before its playbackstop (a gap of no item yet)
var dropped = null; // a move whose Stop still waited as something else was picked, carried out at the playbackstop it waited for (carryOutDropped). ended: that has come
var queuePresses = []; // Next, Previous and queue entries asked for whose play hasn't come: { entry, at, n: its place among the plays' numbers }, one an entry
var stopBefore = null; // the last Stop: a gap's, a move's, or one with nothing playing (first). plays: the plays numbered by then; left: those of them left to Jellyfin (stopPlays)
var stopsWithoutNext = 0; // playbackstop events naming no next item for those players: each a stop Jellyfin carried out
var NEXT_CLEAN_AFTER = 10000;
var NEXT_HOLD = 30000;
var NEXT_WAIT = 2000; // how long a Stop waits for onPlaybackChanging's own stop (the fade-out: 0.7 s)
var themeItems = {}; // by Id, the items of its theme plays
var themeOwed = false; // jellyfin-web may owe its theme a stop: from a theme's play until something else starts, or that stop comes (themeStopAnswered)
var themeTaken = false; // a stop taken for that one as an item picked over the theme was coming

// ------------------------------------------------------------------ next-stop: the gap, the move and the players

// Here, from a playbackstop naming a next item (for one of Jellyfin's own players) until playbackstart,
// playbackcancelled, playbackerror or a new playbackManager.play, a playbackManager.stop is a Stop in the gap. Once
// it settles, if Jellyfin heard no stop (no playbackstop without a next item for one of those players meanwhile: the
// player's currentSrc() can't say, the video player's keeping the ended item's), the stopped player's stream (the
// ended item's, already reported stopped) is let go and its 'stopped' handed to Jellyfin, whose onPlaybackStopped
// stops as at any Stop (_playNextAfterEnded false: the queue cleared, playbackstop without a next item, the player
// let go); a nextTrack still to come finds no next item. The gap's next item stays held after the Stop, whatever is
// picked meanwhile: its play coming after the Stop isn't started (its answer never comes: playbackManager has
// nothing more to do for it), the player's stream put back as it was (what plays there, or nothing) and, unless
// something was picked since, Jellyfin's spinner hidden. One under way at the Stop has its answer withheld the same
// way, and if its media plays after all, it is torn down as Jellyfin's destroyPlayer does (no 'stopped': Jellyfin has
// stopped), unless the player has begun a play since that no Stop held. With one under way, a play of any entry the
// item has in the queue at the Stop is held too (queued: Next as the item loads asks for the queue's); another play
// of the item is a later pick's (an album starting with it), not of that queue. The hold ends with the play refused
// or withheld, once the item is picked again, or after 30 s. Something picked after the Stop is the user's: no stop
// is handed to Jellyfin from then on.

// from: the player the gap or move began from (the one a playbackstop named, or the one playing at the pick).
function newGap(item, from) {
    return { item: item, from: from, stopped: false, player: null, empty: false, heard: 0, picked: false, counted: false, bug: false, played: false, underWay: false, queued: [] };
}

// A playbackManager.stop naming a player that isn't the current one is left to Jellyfin: every Stop the user presses
// names the current player (the now-playing bar, the remote control page, the video page, the media session all
// follow playerchange) or none, and the current player changes only in onPlaybackStarted. Such a stop is
// jellyfin-web's own: remotecontrolautoplay's of the local player a remote device has just taken over from, or a
// failed play's cleanup of the player it failed in (playAfterBitrateDetect, for an item not from the server or a
// book). In a gap it would hold the next item and, Jellyfin hearing no stop from a player holding nothing, be taken
// for the bug. One exception: with no player current, a stop naming the player the gap or move began from is the
// user's. A player let go as onPlaybackChanging's stop leaves it current with nothing loaded (stale-player lets
// Jellyfin's go there in the Android app, DogEar its own) is let go without a playerchange, so the now-playing bar's
// Stop still names it. A Stop naming none then (the Android app's notification, a remote's Stop) is for one of
// Jellyfin's players the gap or move began from, and Jellyfin's stop is given that player, as the bar's Stop gives
// it: with none current, Jellyfin's own stop would do nothing, and the Stop would be lost. Another plugin's player is
// left to that plugin.

// Whether a playbackManager.stop in gap or move g is the user's Stop (see above): no player named, the current one,
// or, with none current, the one g began from. One naming none that may be jellyfin-web's own, of its theme, isn't
// asked here: the stop hook has it first (themeStopAnswered).
function usersStop(player, current, g) {
    return !player || player === (current || g.from);
}

// Only Jellyfin's own players whose queue playbackManager runs: a player with a queue of its own (the Android app's
// ExoPlayer: getPlaylist) moves on by itself, and no gap opens at its items' ends. Once a gap or move is open, its
// play is wrapped too: playbackManager hands it the new list once the server has answered (sendPlaybackListToPlayer),
// and it never becomes current nor announces playbackstart, so that play ends the gap or move, and after a Stop in
// it isn't started, as a held item's play. Another plugin's player that
// playbackManager drives handles a stop between its items itself: a gap opens at its playbackstop too, but a Stop
// in it is left to that player (nothing judged, nothing handed to it), and only the next item's play coming after
// the Stop in one of Jellyfin's players is held (a book in DogEar's player, then a song: DogEar has Jellyfin stop,
// but the song's play already under way went on). mpv's players (Jellyfin Desktop) stop as jellyfin-web's do.

// Each of Jellyfin's own players' play wrapped before the next item plays (it may play in another of them: a song
// after a video, a film in the Android app's player).
function wrapNextPlays(pm) {
    pm.getPlayers().forEach(function (player) {
        if (queuedPlayer(player)) {
            onPlay(player, '__wcfNextPlay', nextPlay);
            if (webPlayer(player)) {
                onPlay(player, '__wcfEndedLoad', endedLoad); // around nextPlay, whose answer it takes
            }
        } else if (jellyfinPlayer(player)) {
            onPlay(player, '__wcfNextPlay', ownQueuePlay);
        }
    });
}

// The next item a playbackstop names (its Id): onPlaybackStopped's and onPlaybackChanging's name the item,
// nextTrack's late one (for another player) its queue entry ({ item, index }).
function nextOf(info) {
    var next = info.nextItem;
    return (next && (next.Id || (next.item && next.item.Id))) || null;
}

// One whose queue playbackManager runs (DogEar's for books, say).
function otherQueuedPlayer(player) {
    return otherLocalPlayer(player) && typeof player.getPlaylist !== 'function';
}

// ------------------------------------------------------------------ next-stop: a Stop in a gap or a move

// A Stop pressed just after Next, Previous, a queue entry or something else picked (playbackManager's nextTrack,
// previousTrack, setCurrentPlaylistItem, play) while the item before still plays comes before that playbackstop:
// playInternal first fetches the item (and its intros), runs the pre-play checks and checks the network
// (detectBitrate: a bitrate test once an hour), and only then has onPlaybackChanging stop the item playing. A Stop
// until then stops that item, and the new one plays after it (playAfterBitrateDetect, with no player to stop, plays
// it all the same): seen live on 12.4 with Alpha picked while a song played, its intros' fetch held. A Stop while
// onPlaybackChanging's own stop is under way (the audio player's 0.7 s fade-out when the new item opens in another
// player) cuts that fade-out short (stop's cancelFadeTimeout), so neither stop's promise ever settles: Jellyfin,
// which stopped listening to the player's 'stopped' for its own stop, hears neither, and nothing more happens: the
// song left current and paused, the queue kept, the spinner shown, the server never told it stopped (seen live on
// 12.4, a video picked while a song played). So such a move (from that call while one of these players holds an
// item until the playbackstop naming the new item, its play, or playbackstart, playbackcancelled or playbackerror)
// is a gap too, its new item not known yet: a Stop in it is carried out by Jellyfin as usual, and the move's play
// that comes after is refused as a held item's is (no playbackstop since: the first play of one of these players;
// else, at its playbackstop, as a Stop in that gap). While onPlaybackChanging's stop is under way (Jellyfin not
// listening to that player's 'stopped': it listens again once its stop has ended), the Stop waits for it, 2 s at
// most, and then is one in the new item's gap. A move begun after the Stop drops it (a pick after the Stop is the
// user's).
//
// Of several items picked over the one playing, a Stop in a gap or a move is for all: every play asked for before it
// goes no further, by the plays' numbers, as after a Stop before a first start (rule 1 there), but for one a player
// already has. Next, Previous and a queue entry have no number: their plays are told by the queue's entry (pressOf).
// (With skipped-load on, the gap may be of an item that a later pick has kept from playing already: held
// alone, the later pick played.)
//
// What loads in another player than the one Jellyfin's stop is for (a film picked while a song plays) is ended at the
// Stop, as before a first start (rule 2 there: endUnderWay). Withheld only as it answers, a film would have begun to play
// and asked for the video page (htmlVideoPlayer's onPlaying: showVideoOsd, before its play answers), which, shown with
// no player, goes Home or stays empty (playback/video/index.js v12.4 lines 581-586 and 1668-1714).
//
// Left to Jellyfin, the Stop lost as without the fix:
// - A video picked while an item plays in another player, once its play is under way in a player of Jellyfin's that isn't
//   jellyfin-web's (mpv's: nextPlay), whose load can't be ended. A second Stop, once it plays, stops it.
// - A Live TV channel (liveStream).
// - An item picked once the pick before it has stopped the one playing (that pick's gap ends there, and no move begins,
//   the player holding nothing): a Stop until the later one reaches its player. Not where skipped-load has let that
//   player go for the later pick (its rule 8): with none current, the Stop is one before a first start.
// And Next pressed after a Stop, in the fade-out it waits for, plays its item with no queue behind: the Stop emptied it.

// jellyfin-web stops its theme media by itself, naming no player, as the theme's page is left (themeMediaPlayer.js
// v12.4 lines 54-60). It owes that stop from a theme play's answer until something that isn't a theme's starts
// (lines 46-48 and 135-141), or until it has made it. So while it may (themeOwed: from a theme's play, its call or
// its answer, until a playbackstart of an item that isn't a theme's), the first stop naming no player isn't held as
// the user's when what is coming isn't a theme's: in the gap of such an item, or in a move begun by a pick that
// isn't a theme's. Held, it kept the item picked from playing (seen live on 12.4: a film's Play clicked over its
// theme song, Home opened 0.1 to 2 s later, the film never played; with no plugin it plays from the fade-out's end
// on). Still held: one before another theme (Next within a theme's songs, the next page's theme picked over this
// one), which it is for too. Not held, the stop is passed on to Jellyfin, which stops the theme if it still plays
// and otherwise reaches a player holding nothing, except in two places, where it is answered with nothing done (the
// theme is being stopped, or has been, by the change itself):
// - while onPlaybackChanging's stop is under way (Jellyfin not listening to the current player's 'stopped': the
//   theme song's 0.7 s fade-out for a film): passed on, it cuts the fade-out short and the change never goes on
//   (above; seen live on 12.4 with no plugin, Home opened 0.1 to 0.5 s after Play: the film never played);
// - once the current player, the theme's, loads the item picked (its stream, set before its play: playbackmanager.js
//   v12.4 line 2768): passed on, the stop reaches that load, whose play answers all the same (seen live on 12.4 with
//   no plugin: a song picked over a theme song, its file held, reported started with nothing playing, or stopped; a
//   film over a theme video, the same, its saved place lost to the 0:00 it was reported at).
// A user's own Stop naming no player (a remote's, another device's) that comes first can't be told from it, and is
// answered the same: the item picked plays. When jellyfin-web's comes doesn't tell them apart: at once for a page
// with no item, after two requests for an item's page, even once something is picked there, and not at all for a
// page with the same theme (themeMediaPlayer.js v12.4 lines 80-133). Any later stop, and any naming the player (the
// now-playing bar's), is held as the user's, but for the first after another pick made while only the theme has
// started (themeTaken: the one taken may have been the user's).
// Whether such a stop is answered with nothing done; else it is passed on. h: the gap or move, if one is open (none
// once a channel loads, or a film over a theme song: nextPlay).
function themeStopAnswered(h, current) {
    var loads = streamItem(current && current.streamInfo);
    return (!!loads && themeItems[loads] !== true) || (!!h && !!current && !listening(current, 'stopped'));
}

// stop: playbackManager's stop under next-stop's step (the fixes hooked before it, then Jellyfin's).
function onNextStop(pm, info, stop) {
    var other = !!info && otherQueuedPlayer(info.player);
    if (!info || (!other && !queuedPlayer(info.player))) {
        return;
    }
    if (!other) {
        info.player.__wcfPlaying = null;
    }
    if (!info.nextItem) {
        if (!other) {
            stopsWithoutNext++;
            dropped = null; // Jellyfin has stopped
        }
        return;
    }
    if (dropped && dropped.player === info.player) {
        dropped.ended = true;
        gap = null;
        afterDropped();
        return;
    }
    var m = move, next = nextOf(info);
    if (!next) {
        return;
    }
    move = null; // its gap from here
    if (!gap || gap.item !== next) {
        gap = newGap(next, info.player);
        gap.other = other;
    }
    wrapNextPlays(pm);
    if (m && m.stopped) {
        gap.counted = m.counted; // one Stop
        // The Stop pressed during the move, now one in its gap: Jellyfin's stop (for the first time, if the Stop
        // waited) once this playbackstop has reached every listener.
        var d = m.deferred, player = info.player;
        m.deferred = null;
        var done = stopInGap(gap, player, function () {
            return new Promise(function (resolve) {
                setTimeout(resolve, 0);
            }).then(d ? d.run : function () {
                return stop.call(pm, player);
            });
        });
        if (d) {
            d.resolve(done);
        }
    }
}

// The entries (PlaylistItemId) item has in playbackManager's queue now; none if it can't be read.
function queuedEntries(item) {
    try {
        return foundPm._playQueueManager.getPlaylist().filter(function (i) {
            return i.Id === item;
        }).map(function (i) {
            return i.PlaylistItemId;
        });
    } catch (e) {
        return [];
    }
}

// A Stop in gap g, for player p: its next item held (its play refused, or withheld), and once Jellyfin's stop (run)
// has settled, carried out if Jellyfin set it aside. run's answer.
function stopInGap(g, p, run) {
    gap = null;
    heldGap = g; // its next item's play refused, or withheld as it answers
    g.stopped = true;
    g.queued = queuedEntries(g.item);
    g.player = p;
    g.empty = !holdsSource(p); // where a buggy Jellyfin hears nothing (the audio player after an item's end)
    g.heard = stopsWithoutNext;
    stopPlays(g);
    endUnderWay(g, p);
    setTimeout(function () {
        if (heldGap === g) {
            heldGap = null;
        }
    }, NEXT_HOLD);
    return afterSettling(run, function () {
        attempt('playbackManager\'s stop', stoppedInGap, [g]); // failing, stopped as Jellyfin left it
    });
}

// The stop a dropped Stop waited for has ended. Jellyfin keeps that player current with no stream until the next item
// starts, and would throw there at something picked since (playbackmanager.js v12.4 3617), which is lost. So the Stop is
// carried out now, whichever item the player was stopped for. What was asked for before the Stop goes no further
// (stoppedBefore). What was picked since goes on with nothing playing (first): a Stop in its move is one
// before a first start (stopFirst). With the player holding a stream again (skipped-load keeps a theme's place with
// one), or the fix only watching, all is left as Jellyfin has it; and once the bug is seen then, heldPlay asks again.
// Whether the Stop was carried out.
function carryOutDropped() {
    var d = dropped, player = d && d.player;
    if (!d || !d.ended || !repairing('next-stop') || foundPm.syncPlayEnabled || player.streamInfo || !listening(player, 'stopped')) {
        return false;
    }
    dropped = null;
    if (move) {
        move.first = true;
    }
    handStopped(player);
    stepped(d, stopWords(d).kept);
    return true;
}

// That, once the playbackstop has reached every listener. A Stop already waiting in the move of what was picked since is
// carried out by the same, or as Jellyfin has it.
function afterDropped() {
    var waiting = move && move.deferred;
    if (waiting) {
        move.deferred = null;
    }
    Promise.resolve().then(function () {
        var done = attempt('playbackManager\'s stop', carryOutDropped, []);
        if (waiting) {
            waiting.resolve(done ? undefined : attempt('playbackManager\'s stop', waiting.run, []));
        }
    });
}

// Next, Previous or a queue entry asked for (queueItemAsked's arguments): noted by the entry it goes on to, which its
// play's stream names, as it has no number.
function notePress(pm, method, asked) {
    var item = queueItemAsked(pm, method, asked);
    var entry = item && item.PlaylistItemId;
    if (entry) {
        queuePresses = queuePresses.filter(function (p) { return p.entry !== entry && Date.now() - p.at < NEXT_HOLD; });
        queuePresses.push({ entry: entry, at: Date.now(), n: keepPlayNumber() });
    }
}

// The number of the last press that went on to a queue's entry (a stream's), its play not come yet, or 0. With one before
// a Stop and one after it, both plays go on: which of the two is whose can't be told, and the later one is wanted.
function pressOf(entry) {
    var press = queuePresses.filter(function (p) { return p.entry === entry; })[0];
    return press ? press.n : 0;
}

// Next, Previous, a queue entry or a pick while one of those players holds an item: a move, until its playbackstop.
function beginMove(pm) {
    var player = currentPlayer(pm);
    if (move) {
        endMove(move, true); // a pick after a Stop is the user's: that Stop no longer waits
    }
    if (queuedPlayer(player) && holdsSource(player)) {
        move = newGap(null, player);
        wrapNextPlays(pm);
    }
}

// The move over (its new item started, failed or was cancelled, another begun, or its time up): a Stop still waiting
// for onPlaybackChanging's stop goes to Jellyfin now, unless dropped.
function endMove(m, drop) {
    if (move === m) {
        move = null;
    }
    var d = m.deferred;
    m.deferred = null;
    if (d) {
        dropped = drop ? m : null;
        try {
            d.resolve(drop ? undefined : d.run());
        } catch (e) {
            d.resolve(); // Jellyfin's stop failed: as far as it got
        }
    }
}

// A Stop in move m, for player p (run: Jellyfin's stop): carried out by Jellyfin, the move's new item held. While
// onPlaybackChanging's own stop of that player is under way, the Stop waits for it (2 s at most); its answer then
// settles once it has run.
function stopInMove(m, p, run) {
    m.stopped = true;
    m.player = p;
    m.heard = stopsWithoutNext;
    stopPlays(m);
    setTimeout(function () {
        if (move === m) {
            endMove(m);
        }
    }, NEXT_HOLD);
    if (!p || listening(p, 'stopped')) {
        return run();
    }
    setTimeout(function () {
        if (m.deferred) {
            endMove(m); // onPlaybackChanging's stop never ended: Jellyfin's stop all the same
        }
    }, NEXT_WAIT);
    m.answer = new Promise(function (resolve) {
        m.deferred = { run: run, resolve: resolve };
    });
    return m.answer;
}

// ------------------------------------------------------------------ next-stop: a Stop before a first start

// A Stop pressed while a first item loads, with no player current, is lost: stop acts on the player named or the
// current one (playbackmanager.js v12.4 lines 4066-4078), a player becomes current only as its start is reported
// (onPlaybackStarted, line 3366), and nothing cancels a play under way, so the item plays when it arrives. Seen live
// on 12.4 with no plugin: a song's file held, a film's PlaybackInfo or file held, a film's Resume pressed twice (it
// plays twice at once), a song and a film picked one after the other (both play); stop(), and a TV remote's Stop key.
// So a Stop naming no player, with none current, stops every play asked for before it, by the plays' numbers ("a
// number for each play"; Shaka Player's unload does the same to a load under way, lib/player.js operationId_):
// 1. One still being fetched is refused where the players are asked whether they can play its item, before anything
//    is stopped or asked of the server for it (askedAfterStop), or, past that, as its player is handed its stream
//    (playAfterStop): not started, its answer never coming, the spinner hidden unless something was picked since.
//    Refused where the players are asked, Jellyfin hides the spinner itself (playbackmanager.js v12.4 2412-2416),
//    whatever was picked since: that pick loads with none. And not refused there while another plugin's player is
//    listed and no player is current: Jellyfin asks every player that plays the media type (3057), so the answer of
//    one of Jellyfin's would end a play bound for that plugin's player (a book for DogEar's). With a player current
//    (something picked since the Stop), it is refused there whichever player it was bound for: Jellyfin stops that
//    player for it next (2638-2646), and a refusal at its stream would leave nothing playing.
// 2. One under way in jellyfin-web's audio or video player (it holds a stream that hasn't started) is ended at the
//    Stop, as that player's own stop would end it, but with no 'stopped': the player torn down and its element
//    emptied (hls.js's stopLoad ends its requests under way the same way), so that a film never begins to play, nor
//    asks for the video page (above), and its answer withheld when it comes (endedLoad). A film
//    handed to its player before the page's first video element is made (the player waits for its style sheet,
//    htmlVideoPlayer/plugin.js v12.4 1803-1806) is torn down as it answers: by then it has asked for the page,
//    which goes Home (seen live on 12.4 with the fix watching).
// 3. A song under way in another of Jellyfin's players whose queue playbackManager runs (mpv's audio player, in
//    Jellyfin Desktop) has its answer withheld, and the player torn down then if it holds a source (nextPlay), as a
//    song's in its gap is. mpv's destroy stops the one native player both of mpv's players drive (jellyfin-desktop
//    native/mpvAudioPlayer.js 140-141, read at master; not tried on a device).
// Nothing played, so nothing is handed to Jellyfin (no player to let go, no queue set yet), but for a player skipped-load
// let go of for the picks (letGoPlayer), whose item had: its 'stopped' is, and a Stop naming it, the now-playing bar's, is
// one of these too. Something picked after the Stop has a higher number, and plays.
// jellyfin-web's own stop of its theme media is never taken for one: the first stop naming no player that it may owe is
// answered before (themeOwed). Where the user's own came first, naming none, with the theme as the last thing played,
// jellyfin-web's comes later, and ends an item picked since that still loads as the user leaves the page.
// Left to Jellyfin, the Stop lost as without the fix:
// - One in a SyncPlay group (playbackManager.syncPlayEnabled): the group waits for each member's start (syncPlay
//   QueueCore.js v12.4 lines 169-197), which a withheld play never gives.
// - A Live TV channel once the server has opened its stream (liveStream), and a play with no number.
// - One under way in another plugin's player, or handed to a player with a queue of its own (the Android app's). Of
//   one item picked twice for such a player, one list is still handed after the Stop: a list has only its items'
//   options to go by, which are the newer pick's for both.
// - A video under way in a player of Jellyfin's that isn't jellyfin-web's (mpv's): it can't be kept from asking for
//   the video page (above). And a photo, a book, a PDF or a comic that its player is opening.
// - A film's Resume pressed twice, both presses handed to the player before the page's first video element is made:
//   the player makes two (1803-1806, 1866-1868) and loses track of the first, which plays on. Not with skipped-load
//   on, which hands the player the newer press alone.
// A play left under way goes on as Jellyfin has it, with what follows in it (a film after its intro): its number is
// noted (left), and isn't refused later.
// While the fix only watches, nothing is torn down at the Stop: the bug shows as the item is about to play.

// Which rule above (2 or 3) a play under way in a player (handed stream) meets at a Stop; 0: left to Jellyfin. Rule 3 is for a song's stream alone: a photo, book, PDF or comics player is handed the play's
// options, which name no media type (playbackmanager.js v12.4 2290-2298).
function stopRule(player, stream) {
    if (liveStream(stream)) {
        return 0;
    }
    if (webPlayer(player)) {
        return player.__wcfLoad ? 2 : 0;
    }
    return queuedPlayer(player) && stream.mediaType === 'Audio' ? 3 : 0;
}

// s, a Stop: every play asked for before it goes no further, but those a player has under way that no rule above is for.
function stopPlays(s) {
    if (foundPm.syncPlayEnabled) {
        return;
    }
    stopBefore = s;
    s.plays = playsNumbered;
    s.left = foundPm.getPlayers().filter(function (player) {
        var stream = player.streamInfo;
        return stream && !stream.started && !stopRule(player, stream);
    }).map(function (player) {
        return player.streamInfo.__wcfPlay || numberIn(player.streamInfo.aspectRatio); // another plugin's player still has it there
    });
}

// A Stop with no player current that is the user's (no SyncPlay group), naming none or the one skipped-load let go of.
function stopFirst(pm) {
    var s = move && move.first ? move : newGap(null, null);
    s.first = s.stopped = true;
    stopPlays(s);
    endUnderWay(s, null);
    var player = letGoPlayer;
    if (repairing('next-stop')) {
        if (!s.left.length) {
            hideSpinner(); // else what is left still loads
        }
        letGoPlayer = null;
        if (player && !player.streamInfo) {
            pm._currentPlayer = player; // its item stopped for the picks: the queue and the now-playing bar are still that one's
            handStopped(player);
        }
    }
}

// A Stop (s) ends what is under way in jellyfin-web's players (rule 2 above), but in the one Jellyfin's own stop is for
// (but).
function endUnderWay(s, but) {
    s.loads = foundPm.syncPlayEnabled ? [] : foundPm.getPlayers().filter(function (player) {
        var stream = player.streamInfo;
        return player !== but && stream && !stream.started && stopRule(player, stream) === 2; // else left, or rule 3: nextPlay withholds its answer
    }).map(function (player) {
        var load = player.__wcfLoad;
        load.stopped = s;
        endLoads(player);
        return { player: player, load: load };
    });
    tearLoads(s);
}

// Those loads torn down: at the Stop, or, with the fix only watching, once it has seen the bug.
function tearLoads(s) {
    if (repairing('next-stop')) {
        s.loads.splice(0).forEach(function (l) {
            endLoad(l.player, l.load.stream);
            silenceOrphan(l.player, l.load); // a video's element, out of the page with its source: it would load on
            stepped(s, 'kept an item, loading at a Stop, from playing');
        });
    }
}

// The Stop that play n was asked for before, and that didn't leave it to Jellyfin, or null.
function stoppedBefore(n) {
    var s = stopBefore;
    return s && n > 0 && n <= s.plays && s.left.indexOf(n) < 0 ? s : null;
}

// What to say of a play Stop s keeps from starting: the bug, and what the fix did.
function stopWords(s) {
    if (s.first) {
        return { bug: 'Stop pressed before an item started: it was about to play', kept: 'kept an item from playing after a Stop pressed before it started' };
    }
    return s.item ?
        { bug: 'Stop pressed as the next item was starting: its play came after the Stop', kept: 'kept the next item from playing after a Stop pressed as it was starting' } :
        { bug: 'Stop pressed just after Next or a pick: the new item played after it', kept: 'kept an item from playing after a Stop pressed just after Next or a pick' };
}

// Rule 1, where the players are asked (onPlayAsked): whether play n (0: one with no number, a queue's by item's entry)
// goes no further. A queue's after a Stop in a gap of another plugin's player is left to that player (nextPlay holds it
// if it comes in one of Jellyfin's), but for one that would stop something picked since.
function askedAfterStop(n, item) {
    var s = stoppedBefore(n || pressOf(item.PlaylistItemId));
    if (!s || (!n && s.other && !s.picked) || (!currentPlayer(foundPm) && foundPm.getPlayers().some(otherLocalPlayer)) || !notedBug(s, stopWords(s).bug)) {
        return false;
    }
    if (!n && heldGap && heldGap.item === item.Id) {
        heldGap = null; // its one play
    }
    stepped(s, stopWords(s).kept);
    return true;
}

// ------------------------------------------------------------------ next-stop: the Stop carried out

// Checking: a Stop in the gap (or a move) that Jellyfin set aside, or after which the new item was about to play, is
// the bug (and repaired); a Stop in the gap Jellyfin carried out although the player held nothing (where a buggy
// Jellyfin hears nothing: the audio player after an item's end), with no play of the next item answered within 10 s,
// is a clean pass. Watching: the bug reported, and repaired from then on.

// Whether a playbackManager.play is for item (its items, or the Ids it fetches).
function playsItem(options, item) {
    var items = (options && (options.items || options.ids)) || [];
    return Array.prototype.some.call(items, function (entry) {
        return entry === item || (entry && entry.Id === item);
    });
}

// A playbackManager.stop in the gap, once it has settled. Another plugin's player's stop is that plugin's to carry out.
function stoppedInGap(g) {
    if (g.other) {
        return;
    }
    if (!g.picked && repairing('next-stop')) {
        hideSpinner(); // of what loads no more (a channel's play, ended, never answers)
    }
    if (stopsWithoutNext > g.heard) {
        if (g.empty && checking('next-stop')) {
            setTimeout(function () {
                if (!g.bug && !g.played) {
                    evidence('next-stop', 'clean', 'Jellyfin carried out a Stop pressed as the next item was starting, and nothing played after');
                }
            }, NEXT_CLEAN_AFTER);
        }
        return;
    }
    if (!g.player || g.picked || !notedBug(g, 'Stop pressed as the next item was starting: Jellyfin set it aside')) {
        return;
    }
    tearLoads(g);
    if (finishStop(g)) {
        stepped(g, 'carried out a Stop Jellyfin set aside as the next item was starting');
    }
}

function notedBug(g, detail) {
    g.bug = true;
    return bug('next-stop', detail);
}

// One count for each Stop the fix carried out, whatever it took.
function stepped(g, detail) {
    if (!g.counted) {
        g.counted = true;
        applied('next-stop', detail);
    }
}

function holdsSource(player) {
    try {
        return !!player && typeof player.currentSrc === 'function' && !!player.currentSrc();
    } catch (e) {
        return false;
    }
}

// Whether the stream a player holds is one of a late start (endedLoad): the server was told it started, so Jellyfin
// has its stop still to report.
function lateStart(player) {
    return !!player && !!player.streamInfo && player.streamInfo.__wcfLate === true;
}

// Hands Jellyfin the 'stopped' that the player the Stop was for (else player) didn't fire (once: not after Jellyfin
// has stopped since the Stop, nor once something has been picked since), its stream let go first (but a late
// start's); whether Jellyfin has carried out the stop now. That player, not the next item's: with a song after a
// film, the video player is still current, and only its 'stopped' has Jellyfin let it go (removeCurrentPlayer);
// the audio player, if it never played, fails in Jellyfin's destroyPlayer.
function finishStop(g, player) {
    player = g.player || player;
    if (stopsWithoutNext > g.heard) {
        return true;
    }
    if (g.other || g.first || g.picked || !listening(player, 'stopped') || !window.Events || typeof window.Events.trigger !== 'function') {
        return false; // another plugin's player; a first item (nothing played); the user's pick goes on; or Jellyfin isn't listening (onPlaybackChanging's own stop, under way)
    }
    handStopped(player);
    return stopsWithoutNext > g.heard;
}

// The player's 'stopped', as at playbackManager's own stop: nothing next (4070; a start since the Stop has it otherwise, 3384).
function handStopped(player) {
    if (!lateStart(player)) {
        player.streamInfo = null;
    }
    tellStopped(foundPm, player);
}

// A play of the next item, not started or withheld: playbackManager isn't to have it (the player's stream what plays
// there since a pick, else none), nor its spinner unless something was picked since.
function letGo(g, player, streamInfo) {
    if (player.streamInfo === streamInfo) {
        player.streamInfo = player.__wcfPlaying || null;
    }
    if (!g.picked) {
        hideSpinner();
    }
}

// A held item's play, coming after the Stop (g's): not started (its answer never comes), unless the fix only watches
// or the play has a live stream open on the server.
function heldPlay(g, play, player, streamInfo) {
    if (liveStream(streamInfo)) {
        g.played = true; // left to Jellyfin (see liveStream), nothing judged: no clean pass either
        return play();
    }
    if (!notedBug(g, stopWords(g).bug)) {
        return play();
    }
    try {
        letGo(g, player, streamInfo);
        finishStop(g, player);
        carryOutDropped(); // left until the bug was seen
        stepped(g, stopWords(g).kept);
    } catch (e) {
        hookFailed('a player\'s play', e); // not started all the same
    }
    return new Promise(noop);
}

// ------------------------------------------------------------------ next-stop: the next item's plays

// A play that comes after a Stop: one asked for before it (by its number, or by the entry Next went on to), the held
// gap's item (held: whether this play is its item's; its one play), or the move's (a Stop in it). Its answer, in an
// array (not started, unless the fix only watches), or null: the play goes on. The move is over, but not for one asked
// for before the Stop: the move may be of a pick made since.
function playAfterStop(held, play, player, streamInfo) {
    var n = playNumber(streamInfo), s = stoppedBefore(n);
    if (held) {
        s = s || (n > heldGap.plays ? null : heldGap); // null: asked for since that Stop (an album that begins with it)
        heldGap = null; // its one play, whichever Stop keeps it from starting
    }
    var entry = streamInfo.item && streamInfo.item.PlaylistItemId;
    s = s || (n ? null : stoppedBefore(pressOf(entry))); // still noted after: Next pressed twice has two plays
    if (!s) {
        // Come: with a number too, the one an older press left on the item ("a number for each play").
        queuePresses = queuePresses.filter(function (p) { return p.entry !== entry; });
        s = move && move.stopped ? move : null;
        move = null; // the move's play: a gap of no item, or the move over
    }
    return s && [heldPlay(s, play, player, streamInfo)];
}

// Whether a play is the held gap's: its item's, and with one under way at the Stop, of the queue then.
function heldOne(streamInfo) {
    var g = heldGap;
    return !!g && streamItem(streamInfo) === g.item && (!g.underWay || g.queued.indexOf(streamInfo.item.PlaylistItemId) >= 0);
}

// The play of one of Jellyfin's players with a queue of its own, handed the new list (options.items, see above): the
// gap of an item it holds, or the move, is over; the held gap's item, or any after a Stop in the move, isn't started.
function ownQueuePlay(options, play, player) {
    if (gap && playsItem(options, gap.item)) {
        gap = null;
    }
    var after = playAfterStop(!!heldGap && !heldGap.underWay && playsItem(options, heldGap.item), play, player, options);
    return after ? after[0] : play();
}

// Whether a Stop held a play begun on a player (nextPlay's note of it): one in its gap, one that ended its load, or one it
// was asked for before.
function stoppedPlay(begun) {
    return !!((begun.gap && begun.gap.stopped) || (begun.load && begun.load.stopped) || stoppedBefore(begun.n));
}

// A play under way at a Stop (g's) answers: withheld, the bug, and its media torn down if it plays (tearDown), unless
// the player has begun a play since that no Stop held. One held doesn't count: this load, if it answers after that
// one's, has the player. load: endedLoad's, of one of jellyfin-web's players.
function withheldAnswer(g, player, streamInfo, load, bugDetail, done) {
    if (!notedBug(g, bugDetail)) {
        return false;
    }
    try {
        letGo(g, player, streamInfo);
        finishStop(g, player);
        silenceOrphan(player, load);
        if (stoppedPlay(player.__wcfLastPlay) && holdsSource(player)) {
            tearDown(player);
        }
        stepped(g, done);
    } catch (e) {
        hookFailed('a player\'s play', e); // withheld all the same
    }
    return true;
}

// The play of one of Jellyfin's own players (onPlay), wrapped once a gap opens: the held gap's next item isn't
// started; the open gap's, under way at a Stop, has its answer withheld. Each play begun is noted on its player, with
// its gap: the last one begun (one not started is none) says whether what the player loads is still wanted.
function nextPlay(streamInfo, begin, player) {
    var mine = {}, play = function () {
        mine.load = player.__wcfLoad;
        player.__wcfLastPlay = mine;
        return begin();
    };
    if (isReload(streamInfo)) {
        return play();
    }
    var item = streamItem(streamInfo), after = playAfterStop(heldOne(streamInfo), play, player, streamInfo);
    if (after) {
        return after[0];
    }
    var g = gap;
    if (!g || item !== g.item) {
        mine.n = playNumber(streamInfo);
        return stopRule(player, streamInfo) === 3 ? answerUnless(play(), function () {
            var s = stoppedBefore(mine.n); // a Stop before a first start, since this play began (rule 3)
            return !!s && withheldAnswer(s, player, streamInfo, null, 'Stop pressed while an item loaded: Jellyfin was about to have it playing', 'kept an item, loading at a Stop, from playing');
        }) : play();
    }
    var paged = streamInfo.mediaType === 'Video' && streamInfo.fullscreen !== false; // asks for the video page
    if ((paged && player !== g.from && !webPlayer(player)) || liveStream(streamInfo)) {
        // Under way from here, and left to Jellyfin, a Stop lost as without the fix (above; liveStream). Any other is
        // withheld, below: a Stop empties its player (endUnderWay), which then never begins to play, nor asks for the page.
        gap = null;
        return play();
    }
    g.underWay = true;
    mine.gap = g;
    var load = player.__wcfLoad; // endedLoad's
    // Answered after a Stop in its gap (it came while this loaded): withheld.
    return answerUnless(play(), function () {
        if (!g.stopped) {
            return false;
        }
        if (heldGap === g) {
            heldGap = null; // its one play
        }
        return withheldAnswer(g, player, streamInfo, load, 'Stop pressed while the next item loaded: Jellyfin was about to have it playing', 'kept the next item, loading at a Stop, from playing');
    });
}

// ------------------------------------------------------------------ next-stop: a load a stop ended

// A player's play whose load a stop ended answers as if it had started: the browser refuses the element's play()
// with an AbortError, which playWithPromise swallows (htmlMediaHelper.js v12.4 lines 204-211), and playbackManager
// reports a start for a play refused some other way too (playbackmanager.js v12.4 lines 2774-2777). Seen live on
// 12.4, a film's Resume pressed twice:
// - Stop as the second press's file loads: that load answers just after the Stop, and Jellyfin and the server have
//   the film playing, with nothing loaded;
// - over another item, onPlaybackChanging's stop for the second press ends the first press's load, which answers
//   just after its playbackstop: that start ended the second press's gap, so a Stop from there on wasn't one in it
//   (before the file is asked for, the film played after the Stop).
// So a load is noted as its player is handed it, and a 'stopped' from that player before it answers ends it.
// - Ended by a Stop, its answer is withheld: the bug, repaired and counted. (Shaka Player does the same: an operation
//   answers only while its number is the player's latest, lib/player.js operationId_.) nextPlay's part, inside this
//   one, has the answer first: a Stop in the item's gap is counted there. A Stop pressed before a first start ends
//   the loads under way itself (stopFirst), with no 'stopped' to go by: such a load says which Stop (stopped).
// - Ended by Jellyfin's own stop, for something picked over it, its answer goes on to Jellyfin, which needs it: that
//   start moves the queue to the item (Next pressed again goes on from there), and gives the player back a stream,
//   without which onPlaybackChanging throws at the next pick (line 3617) and the pick is lost. But it is a late start
//   (__wcfLate, on its stream), which ends neither the gap nor the move of what was picked over it.
// Only jellyfin-web's own audio and video players: their 'stopped' comes as the element is emptied
// (onEndedInternal), never late from the item before. Not in a SyncPlay group, which waits for each start, nor a
// channel's stream the Stop's report didn't name (picked twice over nothing, the first press's late start made its
// own the player's): only a stop report closes it (liveStream), so Jellyfin has it playing, for its next stop.

// 'stopped' from a player: its loads not answered yet are over, and the element they load on is kept, as the player's
// destroy, after this, lets go of it.
function endLoads(player) {
    var load = player && player.__wcfLoad;
    if (load) {
        player.__wcfLoad = null; // the next play's is another
        load.ended = true;
        load.stream = player.streamInfo; // the one this stop's report names
        load.el = loadElement(player);
    }
}

// The play of one of those players (onPlay), nextPlay's part in it. load: one for every play since the player's last
// 'stopped'; the next ends them all.
function endedLoad(streamInfo, play, player) {
    if (isReload(streamInfo)) {
        return play(); // stream-stop's
    }
    var load = player.__wcfLoad = player.__wcfLoad || { ended: false, stream: null, el: null, stopped: null }, stops = stopsWithoutNext;
    return answerUnless(play(), function () {
        if (load.ended && !load.stopped && stopsWithoutNext === stops) {
            streamInfo.__wcfLate = true;
            return false;
        }
        if (!load.ended || foundPm.syncPlayEnabled || (liveStream(streamInfo) && load.stream !== streamInfo) ||
            !bug('next-stop', 'Stop pressed while an item loaded: Jellyfin was about to have it playing')) {
            return false;
        }
        attempt('a player\'s play', letLoadGo, [player, load]); // failing, withheld all the same
        return true;
    });
}

// A load ended by a Stop, its answer withheld. Its element, emptied by the stop, given its source after that: silenced
// out of the page, torn down in it, unless a play begun since the Stop has it (one the Stop ended too hasn't). With
// no element yet at the Stop, the one the player has made since is its own. One count for a Stop before a first start.
function letLoadGo(player, load) {
    silenceOrphan(player, load);
    var last = player.__wcfLastPlay.load, detail = 'kept an item, loading at a Stop, from being shown as playing';
    if (last && last.ended) {
        var el = load.el || loadElement(player);
        if (el && el.isConnected && hasSource(el)) {
            tearDown(player);
        }
        hideSpinner(); // the answer would have
    }
    if (load.stopped) {
        stepped(load.stopped, detail);
    } else {
        applied('next-stop', detail);
    }
}

// ------------------------------------------------------------------ next-stop: the hooks

// playbackManager's play: something picked.
function hookPicks(pm) {
    var picked = function (options) {
        gap = null; // something new: a Stop from here on is for it
        var held = heldGap;
        if (held) {
            held.picked = true;
            if (playsItem(options, held.item)) {
                heldGap = null; // picked again: played as asked
            }
        }
        if (stopBefore) {
            stopBefore.picked = true;
        }
        var theme = themePlay(options);
        wrapNextPlays(pm); // whether a move begins or not, for endedLoad
        beginMove(pm);
        // One taken may have been the user's, and jellyfin-web owes its own until something starts: again at each pick.
        themeOwed = themeOwed || theme || themeTaken;
        if (move) {
            move.notTheme = !theme; // what is coming isn't a theme's (themeStopAnswered)
        }
        if (theme) {
            options.items.forEach(function (i) {
                if (i && i.Id) {
                    themeItems[i.Id] = true;
                }
            });
        }
        return theme;
    };
    chainMethod(pm, 'play', function (play) {
        return function () {
            var self = this, args = arguments;
            var theme = attempt('playbackManager.play', picked, [args[0]]); // failing, the play all the same
            var run = function () {
                return play.apply(self, args);
            };
            return !theme ? run() : afterSettling(run, function () {
                // A theme's answer is when jellyfin-web begins to owe it a stop (themeMediaPlayer.js v12.4 46-48).
                themeOwed = true;
            });
        };
    });
}

function hookNextStops(pm) {
    if (typeof pm.stop !== 'function' || typeof pm.getPlayers !== 'function') {
        return;
    }
    var stop = null; // playbackManager's stop under this fix's (the fixes before it, then Jellyfin's), for later too
    chainMethod(pm, 'stop', function (below) {
        stop = below;
        return function (player) {
            var self = this, args = arguments, g = gap, h = g || (move && !move.stopped ? move : null);
            var run = function () {
                return stop.apply(self, args);
            };
            var current = currentPlayer(pm);
            if (themeOwed && !player && (g ? themeItems[g.item] !== true : !h || h.notTheme === true)) {
                themeOwed = false; // taken for jellyfin-web's own, of its theme: it makes one
                themeTaken = !!h;
                return repairing('next-stop') && themeStopAnswered(h, current) ? Promise.resolve() : run();
            }
            if (move && move.deferred && usersStop(player, current, move)) {
                return move.answer; // pressed again while the first Stop waits: passed on, it would cut the fade-out short
            }
            var first = !!h && h.first; // a move carryOutDropped left
            if (!current && !pm.syncPlayEnabled && (h ? first && usersStop(player, current, h) : !player || player === letGoPlayer)) {
                attempt('playbackManager\'s stop', stopFirst, [pm]); // failing, the Stop as Jellyfin has it
            }
            if (!h || first || !usersStop(player, current, h)) {
                return run();
            }
            var stopIn = g ? stopInGap : stopInMove;
            if (player || current || h.other) {
                return stopIn(h, player || current, run);
            }
            return stopIn(h, h.from, function () {
                return stop.call(self, h.from); // naming none, with none current: one of Jellyfin's players h began from
            });
        };
    });
    hookPicks(pm);
    // Jellyfin's own nextTrack at an item's end (and setCurrentPlaylistItem, wrapping round the queue) comes in the
    // gap that end opened: part of it.
    ['nextTrack', 'previousTrack', 'setCurrentPlaylistItem'].forEach(function (name) {
        beforeMethod(pm, name, function (self, args) {
            attempt(name, notePress, [pm, name, args[0]]);
            if (!gap) {
                beginMove(pm);
            }
        });
    });
    onPlaybackEvent(pm, 'playbackstop', function (e, info) {
        onNextStop(pm, info, stop);
    });
    onPlaybackEvent(pm, 'playbackstart', function (e, player) {
        if (!player || themeItems[streamItem(player.streamInfo)] !== true) {
            themeOwed = themeTaken = false; // something that isn't a theme's has started, late or not (themeMediaPlayer.js v12.4 135-141)
        }
        if (!lateStart(player)) {
            gap = null;
            // Kept as a song starts in its own fade-out: Jellyfin still stops that player (3622, 3640).
            if (dropped && (player !== dropped.player || listening(player, 'stopped'))) {
                dropped = null;
            }
            if (move) {
                endMove(move);
            }
        }
        if (queuedPlayer(player)) {
            player.__wcfPlaying = player.streamInfo || null;
        }
    });
    ['playbackcancelled', 'playbackerror'].forEach(function (type) {
        onPlaybackEvent(pm, type, function () {
            gap = null;
            if (move) {
                endMove(move);
            }
        });
    });
}

FIXES['next-stop'] = function () {
    withPlaybackManager(hookNextStops);
    onPlayAsked(askedAfterStop);
    onTrigger('stopped', function (player, args, dispatch) {
        endLoads(player);
        return dispatch();
    });
};
