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
//    player than that one and the current one (which playbackManager has stopped itself), it is torn down.
// 3. The answer to an over load's HEAD request never comes, so its player never gets the source.
// 4. An over load's play answers all the same: aborted, or playing (it waited for something else: hls.js, on its way
//    the first time a page needs it, 179-196). dropLoad (withheld), when
//    - it plays, its player handed nothing since: silenced;
//    - or it was passed, or its player is no longer current (let go for the app's player: stale-player); not when it
//      has taken the element from the item its player was handed after it: Jellyfin then shows it, and can stop it.
//    Else on to Jellyfin: that late start moves the queue's place (next-stop, "a load a stop ended").
// 5. A player still current with no stream, as its load is dropped or theme media kept from playing in it (7), is given
//    that one's: playbackManager can't stop a player with none for the next pick, which is lost (3617). Nor can it add
//    to the queue (3274) or go to the next item (3214) with no player current, so it isn't let go of. That stream only
//    holds the player's place: a reload of its item (a seek, a new quality) isn't played either, and leaves it there.
// jellyfin-web's theme media isn't the user's pick: it passes over nothing but theme media. So:
// 6. Theme media that has started, the current item as another of Jellyfin's players is handed a stream, is stopped in
//    its player, and Jellyfin hears it as any stop: reported, its queue emptied, no player current. Without the
//    fade-out, which would end, and empty the queue, once the new item had started. A Stop's fade-out is cut
//    short for the same reason (its volume is audio-fade's to put back). Not one of onPlaybackChanging, which doesn't
//    listen for the 'stopped' meanwhile (3623): the pick waiting for it would never play. Nor while the theme changes
//    its stream, when Jellyfin ignores a stop (3539).
// 7. Theme media reaching its player as a song or video of the user's loads or plays in another never plays. Nor does
//    it once that item is stopped as it loads, until its play answers: Jellyfin can still start it (next-stop's first
//    part).
// The item that reaches a player last wins, not the one picked last: nothing ties a stream to its pick. With nothing
// playing, a film's request can answer after the song picked over it, which it then takes the place of. And one of the
// user's that has started, picked first or last, plays on beside the other, as Jellyfin has it: stopping it could stop
// the later pick, and would empty a queue both are in.
// In one player a later item, theme media too, takes the place of the other, as Jellyfin has it.
// Left alone: a stream's reload (stream-stop and stream-early see to those); a SyncPlay group, which waits for each
// start; a Live TV channel, whose stream on the server only a stop report closes (liveStream); photos and books, which
// play beside a song; another plugin's player. A Stop while an item loads is next-stop's.
// Not checked after an upgrade: a load dropped here never gets to show whether Jellyfin would have dropped it.
// Retired by a plugin release (FixedIn).
var openLoads = []; // the loads: { stream, player }, and once so: over, passed, told, el (noteElement)
var OPEN_LOADS_AT_MOST = 6; // a load whose play never answers is forgotten after that many more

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

// Rule 2: next, one of Jellyfin's players, is handed a stream.
function passLoads(next, stream) {
    openLoads.forEach(function (load) {
        var player = load.player;
        if (load.passed || !endedBy(stream, load)) {
            return;
        }
        load.over = load.passed = true;
        if (player !== next && player !== currentPlayer(foundPm)) {
            if (player.streamInfo === load.stream) {
                player.streamInfo = null; // as onPlaybackChanging leaves a player it stops
            }
            noteElement(load);
            tellDropped(load);
            attempt('a player\'s play', tearDown, [player]);
        }
    });
}

// Whether a load's player has it in its element, given nothing else since.
function holdsElement(load) {
    var el = loadElement(load.player);
    return load.player.__wcfLastLoad === load && !!el && hasSource(el);
}

// Whether a load's hls.js, come late, has the element of the item its player was handed after it.
function tookElement(load) {
    var player = load.player;
    return !!player._hlsPlayer && isStreamUrl(player.currentSrc(), load);
}

// Rule 4: whether a load's answer is withheld.
function dropsAnswer(load) {
    return load.over && (holdsElement(load) ||
        ((load.passed || load.player !== currentPlayer(foundPm)) && !tookElement(load)));
}

// Rules 3 to 5: a load's answer withheld.
function dropLoad(load) {
    var player = load.player;
    closeLoad(load);
    tellDropped(load);
    silenceOrphan(player, load);
    if (holdsElement(load)) {
        tearDown(player);
    }
    if (!player.streamInfo && player === currentPlayer(foundPm)) {
        holdPlace(player, load.stream);
    }
}

// Rule 5.
function holdPlace(player, stream) {
    player.streamInfo = player.__wcfPlace = stream;
}

// Whether a stream is under way in its player: started, and not ended.
function streamPlays(stream) {
    return !!stream && !!stream.started && !stream.ended;
}

// Rule 6: another player is handed a stream (the same one's is the new one already, not started).
function stopTheme() {
    var player = currentPlayer(foundPm);
    if (webPlayer(player) && streamPlays(player.streamInfo) && themeStream(player.streamInfo) &&
        !player.isChangingStream && listening(player, 'stopped')) {
        foundPm._playNextAfterEnded = false; // as before the stop of any pick (2645): not on to the next theme song
        player.stop(false);
        player._isFadingOut = false; // no fade-out runs on: left set by one cut short, it freezes the player's time
        applied('skipped-load', 'stopped a theme song or video as another item began to load');
    }
}

// Rule 7: whether a song or video of the user's loads or plays in one of Jellyfin's players, but the one now handed
// theme media (its stream is that already). A load that Jellyfin has just stopped for that theme media answers as
// started, its element empty (htmlMediaHelper.js 204-211): it plays nothing.
function userPlaysBeside() {
    var current = currentPlayer(foundPm), el = webPlayer(current) && loadElement(current);
    return (jellyfinPlayer(current) && streamPlays(current.streamInfo) && !themeStream(current.streamInfo) &&
            (!webPlayer(current) || (!!el && hasSource(el)))) ||
        openLoads.some(function (load) {
            return load.player.streamInfo === load.stream && !themeStream(load.stream);
        });
}

// The play of one of Jellyfin's players of songs or videos (onPlay).
function skipPlay(stream, play, player) {
    if (isReload(stream)) {
        var place = player.__wcfPlace;
        if (!place || place.item !== stream.item) {
            return play();
        }
        player.streamInfo = place;
        player.isChangingStream = false; // set until the reload's play answers (1809), which it won't
        return new Promise(noop);
    }
    player.__wcfPlace = null;
    var ours = !!foundPm && !foundPm.syncPlayEnabled;
    if (ours && themeStream(stream) && userPlaysBeside()) {
        if (player === currentPlayer(foundPm)) {
            holdPlace(player, stream);
        } else {
            player.streamInfo = null;
        }
        applied('skipped-load', 'kept a theme song or video from playing beside what was picked');
        return new Promise(noop);
    }
    var load = player.__wcfLastLoad = { stream: stream, player: player }; // a group's too: dropLoad leaves it playing
    if (!ours) {
        return play();
    }
    passLoads(player, stream);
    attempt('a player\'s play', stopTheme, []);
    if (!webPlayer(player) || liveStream(stream)) {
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
        if (load.over) {
            attempt('a player\'s play', dropLoad, [load]);
        }
        return load.over;
    });
}

function hookSkippedLoads(pm) {
    onPlaybackEvent(pm, 'playbackstop', function (e, info) { // rule 2
        if (info && info.nextItem) {
            var next = info.nextItem.playOptions || {}; // what its stream copies: theme media's look
            openLoads.forEach(function (load) {
                load.over = load.over || (load.player === info.player && endedBy(next, load));
            });
        }
    });
    onFetchResult(skipHead);
}

FIXES['skipped-load'] = function () {
    withPlaybackManager(hookSkippedLoads);
    onEachPlayer(function (player) {
        if (jellyfinPlayer(player) && (player.canPlayMediaType('Audio') || player.canPlayMediaType('Video'))) {
            onPlay(player, '__wcfSkipPlay', skipPlay);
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
