/*
 * The fix skipped-load, in parts:
 *   skipped-load: what it fixes, its rules, and its state
 *   a load, and the end of one (rules 2 to 5)
 *   theme media (rule 6)
 *   the item picked last (rules 7 and 8)
 *   a stream handed to a player (rules 3 to 7, and 9)
 *   the hooks
 */
// ================================================================== fix: skipped-load: not reported
//
// Every web player: a song or video picked, and something else picked while it still loads: the first one plays all
// the same once it arrives. Seen live on 12.4 with no plugin (a slow answer held back):
// - a song over another: the audio player first asks the server for the file's type (a HEAD request, where hls.js may
//   play: htmlAudioPlayer/plugin.js v12.4 63-88) and gives its element the source only then (207). Until then its
//   stop finds nothing to stop (246-283), and nothing cancels the request: the song skipped replaces the one that
//   plays, or plays over the video that does, and is the current item, so a Stop is for it;
// - picked with nothing playing, a song and a video both play: playbackManager stops nothing for the second pick, as
//   no player is current until a start is reported (playbackmanager.js v12.4 2642-2648, 3366). A Stop then ends one;
// - Android app, a song's file loading, a video picked for the app's player: the stop ends the song's load, whose
//   play answers as if it had started (htmlMediaHelper.js v12.4 204-211), and the song is shown as playing during
//   the video and after it;
// - a film picked as its page's theme song is about to start: its play finds no player current either, and the two
//   play together to the end of the song, the server having them playing in turn. The song started after the film: a
//   Stop is for the song, and the film plays on, its page left or not.
// Here an item still loading as another reaches its player is dropped (as librespot's play_request_id and Shaka
// Player's operationId_ have it):
// 1. Each song or video playbackManager hands jellyfin-web's audio or video player is a load, until its play answers.
// 2. A load is over once playbackManager has stopped its player for another item (the playbackstop naming one), and
//    passed once one of Jellyfin's players, the apps' included, is handed another song or video. Passed, and in another
//    player than that one and the current one (which playbackManager has stopped itself), it is torn down. An older
//    play's load is over already as playbackManager chooses a player for a newer one (7), and passed when it isn't in
//    the current player, unless that newer one is itself lost (8). The newer one may be for another plugin's player,
//    whose play is out of sight: a song whose file came late played beside the DogEar book picked after it, out of
//    reach of the book's Stop (seen live on 12.4). And a film ended only as it began to play would have asked for the
//    video page (htmlVideoPlayer/plugin.js v12.4 1107-1127). A Live TV channel's stream, which the server has opened by
//    then, is closed with its load, or as its play goes no further (closeLive).
// 3. The answer to an over load's HEAD request never comes, so its player never gets the source.
// 4. An over load's play answers all the same: aborted, or playing (it waited for something else: hls.js, on its way
//    the first time a page needs it, 179-196). dropLoad (withheld), when
//    - it plays, its player handed nothing since: silenced;
//    - or it was passed, or its player is no longer current (let go for the app's player: stale-player); not when it
//      has taken the element from the item its player was handed after it: Jellyfin then shows it, and can stop it.
//    Else on to Jellyfin: that late start moves the queue's place (next-stop, "a load a stop ended").
// 5. A player still current with no stream, or a dropped load's, or theme media kept from playing (6), is given that
//    one's: playbackManager can't stop a player with none for the next pick, which is lost (3617). Nor can it add
//    to the queue (3274) or go to the next item (3214) with no player current, so it isn't let go of. That stream only
//    holds the player's place: a reload of its item (a seek, a new quality) isn't played either, and leaves it there.
// jellyfin-web's theme media isn't the user's pick: it passes over nothing but theme media. And:
// 6. Theme media plays only as the last thing asked of playbackManager.play. While something of the user's is under way
//    (its play not settled, 15 s at most), a play of theme media isn't passed on (playThePick): Jellyfin would stop the
//    item loading for it. Nor does theme media asked for before start then, or once a song or video of the user's has
//    reached a player or started (themeDue): a load of it is over, a stream of it yet to come isn't played, and its
//    player gets back the stream it had (firstPlay). Started before the pick, it is the current item, which Jellyfin
//    stops for the pick (2646). A photo or a book, which plays beside it, only holds it back while asked for.
//    One page's theme media stopped for the next page's leaves its player current with no stream until that one plays:
//    given its last one, so that a pick meanwhile isn't lost (5).
//    Left: a pick stopped or dropped as it loads never settles, so theme media stays silent for the rest of its 15 s
//    (ending it at the Stop was tried: what still starts after one then played with the theme song). And theme media
//    asked for first whose bitrate test ends once the pick loads or plays: Jellyfin stops that for it.
//    playThePick and firstPlay run before every other fix's part, which so never hears of what isn't played (5, 6).
// The item picked last wins, by the plays' numbers ("a number for each play"), whichever reaches a player last:
// 7. A play older than the newest one playbackManager has chosen a player for goes no further (olderPlay): refused
//    before the current player is stopped for it, or, past that, as its player is handed its stream, which is put
//    back as for theme media (6). Seen live with no plugin: with nothing playing, a film whose items the server
//    answers late takes the place of the song picked after it, or plays beside it, a Stop ending one.
//    The user's Next, Previous or queue entry is such a pick too, by its press's number (pressFor); an entry pressed
//    twice has two plays, and the first one to come is played. Jellyfin's own next item, as one ends, is no pick: it goes
//    no further once anything has been picked since that end (pressOver), and makes nothing older.
// 8. A play that finds the current player with no stream is lost (3617): a song playing, a film picked, and
//    another song as the film is fetched or loads its file. As the play is about to be handed on (playChosen), that
//    player, one of Jellyfin's web players left so by the newest play before it, or by Jellyfin's own next item, is let
//    go of, without a word, as it is still the one jellyfin-web's pages show (67-77): the play goes on as over nothing.
//    Only where that one before is sure to go no further (canEndLast): still being fetched, it is refused as it comes
//    (7); loading in one of jellyfin-web's players, its load is ended (2). Not when left so by a play handed to any
//    other player.
//    Not given a stream to hold its place (5): playbackManager would report the item it had as stopped again, at 0:00.
//    Jellyfin's own stop of that player for another player's item tears it down (3626-3631): done here in its place, or
//    a film's box stays in the page (seen live on 12.4). And it is remembered (letPlayerGo): nothing started since, a
//    Stop is for it too (next-stop: stopFirst), or the queue and the now-playing bar keep the item it had.
//    A play with another plugin's mark, a book of DogEar's, makes older ones go no further the same way.
// 9. A song or film picked while a book loads in another plugin's player, whose play is out of sight (2), plays, and
//    that plugin ends the book's load as the song starts (DogEar: giveWay). Where the book starts first, both would
//    play, and a Stop would end the song alone (seen live on 12.4): playbackManager stopped nothing for the song, asked
//    for with no player current. The book isn't this fix's to stop, so the song goes (startedElsewhere): its load as
//    the book starts, or, still being fetched then, as its player is handed its stream.
// Left: the song or film rule 9 drops, though picked last, also when the book has been paused since, or failed
// (playbackManager reports that as started too, 2774-2782): nothing plays then. No wait or look at its pause tells a
// failed start apart in every case. One of the user's that has started in Jellyfin's players, picked first or last,
// plays on beside the other, as Jellyfin has it: stopping it could stop the later pick, and would empty a queue both
// are in. A play with no number (theme media) is told from the others by where it is. A newer play that fails once the
// older one was refused or dropped leaves nothing playing. A play is numbered as playbackManager.play is called: what
// jellyfin-web asks the server for first (an instant mix, a trailer, a programme of a channel) counts as picked when that
// answer comes. Lost as before: a pick made while the one before it, picked over a playing item, loads in a player that
// isn't one of jellyfin-web's two.
// In one player a later item takes the place of the other, as Jellyfin has it.
// Left alone: a stream's reload (stream-stop and stream-early see to those); a SyncPlay group, which waits for each
// start; photos and books, which play beside a song (handed to their player with no word to playbackManager: playOther,
// 2343); another plugin's player. A Stop while an item loads is next-stop's.
// Not checked after an upgrade: a load dropped here never gets to show whether Jellyfin would have dropped it.
// Retired by a plugin release (FixedIn).
var openLoads = []; // the loads: { stream, player }, and once so: over, passed, told, el (noteElement)
var picksUnderWay = []; // when each play not of theme media was asked for, until it settles
var stoppedFor = null; // the number of the last play playbackManager stopped another plugin's player for (playChosen)
var themeIds = null; // the items of the last theme media asked for, no song or video of the user's since
var OPEN_LOADS_AT_MOST = 6; // a load whose play never answers is forgotten after that many more

// ------------------------------------------------------------------ skipped-load: a load, and the end of one

// Whether a load is ended by a stream one of Jellyfin's players goes on to: theme media ends theme media alone.
function endedBy(stream, load) {
    return !themeStream(stream) || themeStream(load.stream);
}

// Whether url is a load's: its stream's, with the place to start at (#t=) or not.
function isStreamUrl(url, load) {
    return String(url).split('#')[0] === load.stream.url;
}

function closeLoad(load) {
    openLoads = openLoads.filter(function (l) { return l !== load; });
}

// The element a load began on, noted before the player's destroy lets go of it.
function noteElement(load) {
    load.el = load.el || loadElement(load.player);
}

function tellDropped(load) {
    if (!load.told) {
        load.told = true;
        applied('skipped-load', 'kept an item from playing: another was picked while it loaded');
    }
}

// Rule 2: loads, which another item passes over: next is the player it is handed to (none if not known yet). In the
// current player, the report of playbackManager's stop there has the server close a channel's stream.
function passLoads(loads, next) {
    loads.forEach(function (load) {
        var player = load.player;
        if (load.passed && (load.el || player.__wcfLastLoad !== load)) {
            return; // else its element came since: a page's first <video> waits for a style sheet (1803-1806)
        }
        load.over = load.passed = true;
        if (player !== next && player !== currentPlayer(foundPm)) {
            noteElement(load);
            tellDropped(load);
            tearLoad(load);
        }
    });
}

// Rule 2, as a player is chosen for a newer play: older plays' loads. The current player's own is only over:
// playbackManager stops that player itself, and the load's file may come during that stop's fade.
function endOlder(current) {
    var older = openLoads.filter(function (load) {
        return ownNext(load.stream) || isOlder(pickNumber(load.stream));
    });
    older.forEach(function (load) {
        load.over = true;
    });
    passLoads(older.filter(function (load) {
        return load.player !== current;
    }));
}

// Whether a load's player has it in its element, given nothing else since.
function holdsElement(load) {
    var el = loadElement(load.player);
    return load.player.__wcfLastLoad === load && !!el && hasSource(el);
}

// Whether a load's hls.js, come late, took the element of the item its player was handed after it (it may have failed
// there since). Not a film's own element, out of the page by then.
function tookElement(load) {
    var player = load.player, gone = load.el && !load.el.isConnected;
    return player.__wcfLastLoad !== load && !gone && !!player._hlsPlayer && isStreamUrl(player.currentSrc(), load);
}

// Whether a load is over (rules 2 and 6).
function isOver(load) {
    load.over = load.over || (themeStream(load.stream) && !themeDue(load.stream));
    return load.over;
}

// Rule 4: whether a load's answer is withheld.
function dropsAnswer(load) {
    return isOver(load) && (holdsElement(load) ||
        ((load.passed || load.player !== currentPlayer(foundPm)) && !tookElement(load)));
}

// Rules 3 to 5: a load's answer withheld.
function dropLoad(load) {
    var player = load.player;
    closeLoad(load);
    tellDropped(load);
    silenceOrphan(load);
    if (holdsElement(load)) {
        tearDown(player);
    }
    if (player === currentPlayer(foundPm) && (!player.streamInfo || player.streamInfo === load.stream)) {
        holdPlace(player, load.stream);
    }
}

// Rule 5: stream, as one that hasn't started or ended: the other fixes would take it for what plays, or has just ended
// (early-pause: a Pause lost). And as one the server opened no stream for, closed already: neither its stop's report nor a
// change of its stream names it (2221, 1720).
function holdPlace(player, stream) {
    player.streamInfo = player.__wcfPlace = copyOf(stream, {
        started: false,
        ended: false,
        liveStreamId: null,
        mediaSource: copyOf(stream.mediaSource, { LiveStreamId: null })
    });
}

// ------------------------------------------------------------------ skipped-load: theme media

// Rule 6: whether something of the user's is under way.
function pickUnderWay() {
    var now = Date.now();
    picksUnderWay = picksUnderWay.filter(function (at) { return now - at < PLAY_SETTLES; });
    return picksUnderWay.length > 0;
}

// Rule 6: whether theme media may start.
function themeDue(stream) {
    return !!themeIds && themeIds.indexOf(streamItem(stream)) >= 0 && !pickUnderWay();
}

// Rule 6, at each playbackManager.play: run, the play below, or theme media's never answered.
function playThePick(options, run) {
    if (!themePlay(options)) {
        var at = Date.now();
        picksUnderWay.push(at);
        return afterSettling(run, function () {
            var i = picksUnderWay.indexOf(at);
            if (i >= 0) {
                picksUnderWay.splice(i, 1);
            }
        });
    }
    if (pickUnderWay() && !foundPm.syncPlayEnabled) {
        tellRefused();
        return new Promise(noop);
    }
    themeIds = options.items.map(function (item) { return item.Id; });
    return run();
}

function tellRefused() {
    applied('skipped-load', 'kept a theme song or video from playing beside what was picked');
}

// ------------------------------------------------------------------ skipped-load: the item picked last

// Rule 7, as playbackManager is about to choose a player for play n, of item: whether it goes no further.
function playAsked(n, item) {
    var press = pressFor(n, item);
    if (!playsHere(foundPm) || !(press ? pressOver(press) : isOlder(n))) {
        return false;
    }
    tellOlder();
    return true;
}

// Rule 8: whether what the current player was stopped for goes no further once a newer play is chosen a player for: the
// newest play, or Jellyfin's own next item, still being fetched (7), or a load of one of jellyfin-web's players (2).
function canEndLast() {
    return playPending() || queuePresses.some(function (press) {
        return press.own && press.chosen && !pressOver(press);
    }) || openLoads.some(function (load) {
        return ownNext(load.stream) || pickNumber(load.stream) === newestPlay;
    });
}

// The press a stream is handed over for, or null. Told as it is first handed over: a later press of its entry is another
// play's.
function streamPress(stream) {
    if (!Object.prototype.hasOwnProperty.call(stream, '__wcfPress')) {
        Object.defineProperty(stream, '__wcfPress', { value: isReload(stream) ? null : pressFor(playNumber(stream), stream.item) }); // not enumerable: copied nowhere
    }
    return stream.__wcfPress;
}

// Whether a stream is of Jellyfin's own next item.
function ownNext(stream) {
    var press = streamPress(stream);
    return !!press && press.own;
}

// The number of the play a stream is of, or of the user's press of Next, Previous or the queue's entry it plays; else 0.
function pickNumber(stream) {
    var press = streamPress(stream);
    return !press ? playNumber(stream) : press.own ? 0 : press.n;
}

// A press's play came to nothing: no call of its own says so.
function pressFailed(press) {
    press.done = true;
    playSettled(press.n);
}

// Rules 7 and 8, as a player is chosen for play n, of item, which may be older with another plugin's mark.
function playChosen(n, item) {
    var press = pressFor(n, item), current = currentPlayer(foundPm);
    if (press && press.own) {
        press.chosen = true;
        press.done = !!current && !current.streamInfo; // lost (3617)
        return;
    }
    n = press ? press.n : n;
    if (!n || !playsHere(foundPm) || isOlder(n)) {
        return;
    }
    if (otherLocalPlayer(current) && current.streamInfo) {
        stoppedFor = n;
    }
    if (webPlayer(current) && !current.streamInfo) {
        if (heldMove && heldMove.player === current) {
            (pressFor(0, heldMove.item) || {}).done = true; // server-wait's: never answered, and the player let go of for this turn (letPlayPass)
            current = null;
        } else if (canEndLast()) {
            letPlayerGo(current, item);
            current = null;
        }
    }
    olderPlay(n); // the newest, from here on
    if (!current || current.streamInfo) {
        endOlder(current);
    } else if (press) {
        pressFailed(press); // lost (3617)
    }
}

// ------------------------------------------------------------------ skipped-load: a stream handed to a player

function tellOlder() {
    applied('skipped-load', 'kept an item from playing: another was picked after it');
}

function tellBeside() {
    applied('skipped-load', 'kept an item from playing beside a book that had started since it was picked');
}

// Rules 6, 7 and 9: a stream a player is handed and isn't to play: the player keeps the one it had (a player with a
// queue of its own is handed a list, no stream of its), and the play is never answered. current: the current player,
// left with no stream, is given this one's to hold its place (5). Not for an older play's (rule 8 sees to that player
// at the next play): playbackManager would report that item as stopped, at 0:00.
function withhold(player, stream, had, tell, current) {
    if (player.streamInfo === stream) {
        player.streamInfo = had || null;
    }
    if (jellyfinPlayer(current) && !current.streamInfo && stream.item) {
        holdPlace(current, stream);
    }
    tell();
    closeLive(stream);
    return new Promise(noop);
}

// Rule 9: whether play n gives way to a book: not one playbackManager stopped that player for, whose book loading then
// it reports as started all the same, its play() answering as it is ended (seen live on 12.4 with DogEar).
function givesWay(n) {
    return n !== stoppedFor;
}

// Rule 9: whether another plugin's player is current with an item of the user's that playbackManager reported as
// started, its stream being changed or not (a reload's is marked started only as it plays: 1810). One playbackManager
// has stopped for the item now handed over has no stream (3627).
function startedElsewhere() {
    var current = currentPlayer(foundPm), stream = current && current.streamInfo;
    return otherLocalPlayer(current) && !!stream && !themeStream(stream) &&
        (stream.started === true || isReload(stream));
}

// Rules 5 to 7, and 9: a stream reaching a player, before any other fix's part (onPlay).
function firstPlay(stream, play, player) {
    var place = player.__wcfPlace, had = player.__wcfHad, theme = themeStream(stream), n = pickNumber(stream);
    var ours = !!foundPm && !foundPm.syncPlayEnabled, press = streamPress(stream), over = !!press && pressOver(press);
    if (press) {
        press.done = true;
    }
    if (ours && ((n && olderPlay(n)) || over)) {
        playSettled(n); // its call never does: not to be gone back to if the newest fails
        return withhold(player, stream, had, tellOlder);
    }
    if ((n || press) && ours && givesWay(n) && startedElsewhere()) {
        hideSpinner();
        return withhold(player, stream, had, tellBeside);
    }
    playHanded(n);
    if (isReload(stream)) {
        if (place && place.item === stream.item && (had === place || !had || had.item !== stream.item)) {
            player.isChangingStream = false; // set until the reload's play answers (1809), which it won't
            return withhold(player, stream, had || place, noop);
        }
    } else if (theme && ours && !themeDue(stream)) {
        return withhold(player, stream, had, tellRefused, currentPlayer(foundPm));
    } else {
        player.__wcfPlace = null;
    }
    if (!theme) {
        themeIds = null;
    }
    return play();
}

// The play of one of Jellyfin's players of songs or videos (onPlay).
function skipPlay(stream, play, player) {
    if (isReload(stream)) {
        return play();
    }
    var ours = !!foundPm && !foundPm.syncPlayEnabled;
    var load = player.__wcfLastLoad = { stream: stream, player: player }; // a group's too: dropLoad leaves it playing
    if (!ours) {
        return play();
    }
    passLoads(openLoads.filter(function (load) {
        return endedBy(stream, load);
    }), player);
    if (!webPlayer(player)) {
        return play();
    }
    openLoads = openLoads.concat(load).slice(-OPEN_LOADS_AT_MOST);
    return answerUnless(play(), function () { // rule 4
        var drop = dropsAnswer(load);
        attempt('a player\'s play', drop ? dropLoad : closeLoad, [load]);
        return drop;
    });
}

// Rule 3, at each fetch: the HEAD request of a load. Its address names its play session: a song loading twice has two.
function skipHead(input, init, result) {
    if (!openLoads.length || !init || init.method !== 'HEAD') {
        return undefined;
    }
    var load = openLoads.filter(function (l) { return isStreamUrl(input, l); })[0];
    return load && answerUnless(result, function () {
        var over = isOver(load);
        if (over) {
            attempt('a player\'s play', dropLoad, [load]);
        }
        return over;
    });
}

// ------------------------------------------------------------------ skipped-load: the hooks

function hookSkippedLoads(pm) {
    onPlaybackEvent(pm, 'playbackstop', function (e, info) {
        if (!info || !info.player) {
            return;
        }
        var player = info.player, had = player.__wcfHad;
        if (info.nextItem) {
            var next = info.nextItem.playOptions || {}; // what its stream copies: theme media's look
            openLoads.forEach(function (load) { // rule 2
                load.over = load.over || (load.player === player && endedBy(next, load));
            });
            if (had && themeStream(had) && themeStream(next) && !player.streamInfo) { // rule 6
                holdPlace(player, had);
            }
        }
    });
    onPlaybackEvent(pm, 'playbackstart', function (e, player) {
        letGoPlayer = null;
        var stream = player && player.streamInfo;
        if (stream && !themeStream(stream)) {
            themeIds = null; // rule 6: in another plugin's player too
            if (otherLocalPlayer(player)) { // rule 9
                passLoads(openLoads.filter(function (load) {
                    return givesWay(pickNumber(load.stream));
                }), player);
            }
        }
        // Rules 7 and 8: a start names no play, and counts as the newest one's, which so is no failed one (a player
        // of another plugin's is handed its stream out of sight).
        playHanded(newestPlay);
    });
    // A play failed before its player had it. A pick's own call says so as well, within the turn (playSettled); else it is
    // a press's: the oldest still on its way, as the server answers them in turn.
    onPlaybackEvent(pm, 'playbackcancelled', function () {
        var settled = playsSettled;
        setTimeout(function () {
            var press = settled === playsSettled && queuePresses.filter(function (p) { return !p.done; })[0];
            if (press) {
                pressFailed(press);
            }
        }, 0);
    });
    chainMethod(pm, 'play', function (play) {
        return function () {
            var self = this, args = arguments;
            return playThePick(args[0], function () {
                return play.apply(self, args);
            });
        };
    }, null, true);
    onFetchResult(skipHead);
}

FIXES['skipped-load'] = function () {
    withPlaybackManager(hookSkippedLoads);
    onPlayAsked(playAsked);
    onPlayChosen(playChosen);
    onEachPlayer(function (player) {
        if (songOrVideoPlayer(player)) {
            onPlay(player, '__wcfSkipPlay', skipPlay);
            onPlay(player, '__wcfFirstPlay', firstPlay, true);
        }
    });
    onTrigger('stopped', function (player, args, dispatch) { // before the player's destroy
        openLoads.forEach(function (load) {
            if (load.player === player) {
                noteElement(load);
            }
        });
        return dispatch();
    });
};
