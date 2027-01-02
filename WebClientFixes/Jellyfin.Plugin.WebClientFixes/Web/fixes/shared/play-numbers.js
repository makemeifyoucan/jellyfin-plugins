/*
 * A number for each play, in the order they were asked for:
 *   shared: a number for each play: what it is for, which play is the newest
 *   a number for each play: its three steps
 *   a number for each play: a press's, and Jellyfin's own next item
 *   a number for each play: the hooks
 */
// ================================================================== shared: a number for each play
//
// jellyfin-web ties no stream to the playbackManager.play that asked for it: of two picks made one after the other, a
// fix can't tell whose stream a player is handed. Here each play has a number, in the order it was asked for (as Shaka
// Player's operationId_ and librespot's play_request_id have it), carried in the one field playbackManager copies from
// a play to its stream, aspectRatio (playbackmanager.js v12.4 663 and 2761).
// Only the video player reads that field, as it is handed the stream (htmlVideoPlayer/plugin.js v12.4 517), and the
// number is taken out before that:
// 1. At playbackManager.play (numberPlay, under every other step of the script's): the number is what the play's
//    options answer for aspectRatio once that call has returned. playbackManager reads it later (it waits for the
//    items first, 2139-2145, and copies it at 2353); another script's wrapper of play reads what was there, during the
//    call. Not for theme media ('cover'), nor a play for another device's player, which is handed the options
//    themselves (2124). A play with another plugin's mark there (DogEar's plays of its books) has a number too, kept
//    here by its mark (markedPlays): its options, its stream and that plugin's player never see it, and it is that
//    plugin's to end. It only counts, in step 2, as something picked after the older plays. With no such player there
//    (DogEar's didn't load), nothing reads the mark once the call has returned: the play is numbered as any other. A fix that holds a play
//    before this step (filtered-play, while it asks what to queue) keeps the play's number from its press
//    (keepPlayNumber). A press of Next, Previous or a queue's entry has a number the same way (numberPress).
//    A video played from its start, which 12.4 may ask the server's intros for (getIntros, 265-270), goes on as a copy
//    of the item handed over (ownItem): an intro played first reads the play's number from that item (step 2), where
//    each play's options take the last one's place (2353), and a film's page hands over its one item at every press
//    of Play (itemDetails v12.4 1973-1976). With a copy for each press (as videojs-playlist copies the items it is
//    given, and Media3's MediaSourceHolder gives each add of one item a uid of its own), each press's intro reads its
//    own. Seen live on 12.4 with one item for both, and with no plugin: Play pressed twice, both intros fetched
//    before either reaches the video player, which makes two elements; both play, and a Stop ends one. Not a play
//    from a place: no intro is asked for it, and loading-place tells its openings by the options the item has.
// 2. Where playbackManager asks its players whether they can play the item (onPlayAsked: canPlayItem, 3060), which for
//    a play is just before it stops the current player for it (2638-2646). Refused there, the play ends with nothing
//    stopped or changed: the throw is caught where a play's failure is (2412), which only hides the spinner. An intro
//    played first has no options of the play's (2357): the number is read from the item picked (2353, 2366), its
//    play's own copy (step 1), and given to the intro's.
// 3. As a player is handed the stream (playNumber), where the number is taken out of it and of its item's options: an
//    item played again from the queue has none.
// A play that made no stream (refused in step 2, or failed after it) keeps its number on the copy of its options the
// item picked has (2353): another press of that item object, from a place, may still have it to read (the app's
// player's list), so it isn't taken out. Such an item, played again from a queue, goes by that press's number.
// A play with no number (in a SyncPlay group) is as it was without them.
// Two fixes go by the numbers: skipped-load (of two plays, the newer: olderPlay) and next-stop (a play asked for before
// a Stop goes no further: playsNumbered at that Stop). server-wait goes by step 2 alone (onPlayChosen).
var PLAY_NUMBER = /^wcf-play-(\d+)$/;
var playsNumbered = 0; // the plays numbered so far
var newestPlay = 0; // the highest number playbackManager has chosen a player for, unless its play then failed
var newestHanded = false; // whether a player has been handed that one
var newestFailed = false; // whether one picked after it failed, nothing chosen or handed over since
var earlierPlays = []; // the newest ones before it, oldest first: [number, handed], for when it fails
var EARLIER_PLAYS_AT_MOST = 8;
var playAskedFns = []; // the fixes' parts in step 2 (onPlayAsked), the last added first
var playChosenFns = []; // and (onPlayChosen)
var askedNow = null; // the options the players are being asked about, for a play (playAsks)
var askedAhead = null; // those of the queue's next entry, asked about for no play in the turn of a playbackstop (3469, 3584)
var playKept = 0; // the number kept for the play being made (withPlayNumber)
var markedPlays = Object.create(null); // the numbers of those with another plugin's mark, by their mark

function numberIn(value) {
    var m = typeof value === 'string' && PLAY_NUMBER.exec(value);
    return m ? +m[1] : 0;
}

function playMark(n) {
    return 'wcf-play-' + n;
}

// Whether play n (0: a play with no number) is older than the newest one.
function isOlder(n) {
    return n > 0 && n < newestPlay;
}

// The same; and if it isn't, it is the newest.
function olderPlay(n) {
    if (isOlder(n)) {
        return true;
    }
    if (n > newestPlay) {
        if (newestPlay) {
            earlierPlays = earlierPlays.concat([[newestPlay, newestHanded]]).slice(-EARLIER_PLAYS_AT_MOST);
        }
        newestPlay = n;
        newestHanded = newestFailed = false;
    }
    return false;
}

// Play n is over: its playbackManager.play has settled, a press's play has failed, or its stream was withheld. Over
// before a player had it, it never counted: the newest play is the one before it again, which an older one still on its
// way is measured against (with none before, it may play).
function playSettled(n) {
    if (n === newestPlay && !newestHanded) {
        var before = earlierPlays.pop() || [0, false];
        newestPlay = before[0];
        newestHanded = before[1];
        newestFailed = true;
    } else {
        earlierPlays = earlierPlays.filter(function (p) { return p[0] !== n || p[1]; });
    }
    if (newestFailed && !playPending() && !ownComing()) {
        stopLetGo(); // nothing is to come in place of what the player let go of had (skipped-load, rule 8)
    }
}

// Whether the newest play is still on its way to its player.
function playPending() {
    return !!newestPlay && !newestHanded;
}

// Play n's stream is handed to a player.
function playHanded(n) {
    newestFailed = false;
    if (n && n === newestPlay) {
        newestHanded = true;
    }
}

// A play's number, kept from its press by a fix that holds the play before step 1, or for numberPress:
// counted from then on, so that a Stop pressed meanwhile comes after it. Never used when the fix drops the play.
function keepPlayNumber() {
    return ++playsNumbered;
}

// make(), a call of playbackManager.play from that fix, numbered n in step 1.
function withPlayNumber(n, make) {
    playKept = n;
    try {
        return make();
    } finally {
        playKept = 0; // not reached step 1 (another script's wrapper held it): numbered as any play, when it comes
    }
}

// ------------------------------------------------------------------ a number for each play: its three steps

// Step 1: the copy of its item, the first handed over, for a play 12.4 may ask the intros of. What else 12.4 goes by
// (the user's setting, a channel, a recording in progress: 250-264, 266) only leaves a copy nothing needed.
function ownItem(options) {
    var items = options.items, first = Array.isArray(items) && items[0];
    if (first && first.MediaType === 'Video' && !options.startPositionTicks && !options.startIndex &&
        options.fullscreen !== false) {
        options.items = items.slice();
        options.items[0] = copyOf(first);
    }
}

// Step 1.
function numberPlay(pm, play, self, args) {
    var options = args[0], n = playKept || playsNumbered + 1, mark = playMark(n), real, inside = true;
    var run = function () { return play.apply(self, args); };
    playKept = 0;
    if (!options || typeof options !== 'object' || !playsHere(pm) || options.aspectRatio === 'cover') {
        return run();
    }
    if (options.aspectRatio && !numberIn(options.aspectRatio)) {
        if (pm.getPlayers().some(otherLocalPlayer)) {
            return countPlay(n, run, options.aspectRatio);
        }
        real = options.aspectRatio;
    }
    try {
        ownItem(options);
        Object.defineProperty(options, 'aspectRatio', {
            configurable: true,
            enumerable: true,
            get: function () { return inside ? real : mark; },
            set: function (value) { real = value; }
        });
    } catch (e) {
        return run(); // options that can't be changed: a play with no number
    }
    try {
        return countPlay(n, run);
    } finally {
        inside = false;
    }
}

// run, a call of playbackManager.play, as play n (mark: another plugin's, which it carries).
function countPlay(n, run, mark) {
    playsNumbered = Math.max(playsNumbered, n);
    if (mark) {
        markedPlays[mark] = n;
    }
    return afterSettling(run, function () {
        if (mark && markedPlays[mark] === n) {
            delete markedPlays[mark];
        }
        playSettled(n);
    });
}

// The options of the first of items that have a play's number, or null.
function numberedOptions(items) {
    for (var i = 0, count = items ? items.length : 0; i < count; i++) {
        var asked = items[i] && items[i].playOptions;
        if (asked && numberIn(asked.aspectRatio)) {
            return asked;
        }
    }
    return null;
}

// The number of the play these options (a play's, as a player is asked whether it can play its item) are of, or 0.
// One found on the item picked is given to the options, an intro's, so that it goes on to the intro's stream.
function numberAsked(options) {
    var n = numberIn(options.aspectRatio);
    if (options.aspectRatio && !n) {
        return 0; // theme media, another plugin's mark (markedPlays)
    }
    var picked = n ? null : numberedOptions(options.items);
    if (picked) {
        n = numberIn(picked.aspectRatio);
        options.aspectRatio = playMark(n);
    }
    return n;
}

// Whether options are a play's, asked about for its step 2. playbackManager gives a play's options isFirstItem as the
// play begins (2395), and asks about those of an item that may come next too (askedAhead). Each player is asked within
// the turn (3054-3071): the first one asked counts.
function playAsks(options) {
    if (!options || !Object.prototype.hasOwnProperty.call(options, 'isFirstItem') || options === askedAhead || options === askedNow) {
        return false;
    }
    askedNow = options;
    Promise.resolve().then(function () { askedNow = null; });
    return true;
}

// Step 2: asked(n, item) for each play playbackManager is about to choose a player for. n is 0 for one with no
// number, or with another plugin's mark (that plugin ends its own), but for a press's (numberPress). It answers true for a play that isn't to go on. The
// last added is asked first: next-stop's, after skipped-load's, so that a play a Stop ended is refused before
// skipped-load takes it for the newest.
function onPlayAsked(asked) {
    playAskedFns.unshift(asked);
}

// Then chosen(n, item), for each play that goes on: n is a marked one's too, and 0 for one with no number. The first added
// is told first: server-wait's (itemChosen) after skipped-load's, which reads the move it still holds.
function onPlayChosen(chosen) {
    playChosenFns.push(chosen);
}

// Step 2, for a player, if it is one of Jellyfin's that plays songs or videos: a play is asked about once, whichever of the
// players is asked first. Jellyfin's web players have no canPlayItem (a player without one can play the item,
// 3059-3062): they are given one that says so.
function numberAskedPlays(player) {
    if (player.__wcfPlayAsked || !songOrVideoPlayer(player)) {
        return;
    }
    player.__wcfPlayAsked = true;
    noteStreams(player); // for the fixes that put a stream back, or close it (closeLive)
    var make = function (before) {
        return function (item, options) {
            if (playAsks(options)) {
                // In a SyncPlay group a number there is that of a play from before it, of the same item.
                var n = playsHere(foundPm) ? options.__wcfPress || numberAsked(options) : 0;
                if (playAskedFns.some(function (asked) {
                    return attempt('a player asked for an item', asked, [n, item]) === true;
                })) {
                    playOver(n);
                    throw new Error('Web Client Fixes: a play that isn\'t to go on');
                }
                n = n || markedPlays[options.aspectRatio] || 0;
                playChosenFns.forEach(function (chosen) {
                    attempt('a player asked for an item', chosen, [n, item]);
                });
            }
            return before ? before.apply(this, arguments) : true;
        };
    };
    if (!chainMethod(player, 'canPlayItem', make)) {
        player.canPlayItem = make(null);
    }
}

// Step 3: the number of the play a stream handed to a player is of, or 0: taken out of it and of its item's options
// by the first fix to ask, and kept on it for the others. A player with a queue of its own is handed a list, with
// none of the play's options (2493-2505): the number is its items'. An item picked again before this stream reached
// its player (a film's Resume pressed twice: the page hands over its one item each time, itemDetails v12.4 1973-1976,
// and a play from a place has no copy of it, step 1) has the newer play's options by now (2353), whose number stays
// there for that play's stream (2761): a change's stream of the item (isReload), which has none of its own (1763),
// leaves it there too.
function playNumber(stream) {
    if (!Object.prototype.hasOwnProperty.call(stream, '__wcfPlay')) {
        var asked = stream.item ? stream.item.playOptions : numberedOptions(stream.items);
        var n = numberIn(stream.aspectRatio), listed = isReload(stream) ? 0 : numberIn(asked && asked.aspectRatio);
        if (n) {
            stream.aspectRatio = undefined;
        }
        if (listed && (!n || listed === n)) {
            asked.aspectRatio = undefined;
        }
        Object.defineProperty(stream, '__wcfPlay', { value: n || listed }); // not enumerable: copied nowhere
    }
    return stream.__wcfPlay;
}

// ------------------------------------------------------------------ a number for each play: a press's, and Jellyfin's own next item

// Next, Previous and a queue's entry (nextTrack, previousTrack, setCurrentPlaylistItem) are plays too, each with a number:
// playbackManager hands such a play the options the queue's item has (3099, 3222, 3250), one object for all its plays.
// While the call runs, the item has a copy of them instead, with the press's number, which that play alone goes on with
// (steps 2 and 3, as any); then its own again, with what playbackManager changed. Jellyfin's own next item, as one ends,
// is such a press, but no pick of the user's (own).
var presses = []; // their numbers
var PRESSES_AT_MOST = 20;
// Jellyfin's own last one: { n, newest: the newest play at the item's end, done: come, refused or failed,
// asked: Jellyfin's question for the user }.
var ownPress = {};
var PRESS_CHANGES = ['fullscreen', 'isFirstItem', 'mediaSourceId', 'startPositionTicks'];
var endNow = null; // in the turn of an item's end with a next one: the ownPress to come
var ownNext = null; // in the turn Jellyfin's own Next comes in, if it does: its ownPress
var cancelling = false; // as a play is cancelled, until what ends it has run

// At an item's end, with a next one. Jellyfin asks for the user right after this, in the same turn (3594-3599), and once
// that is answered calls nextTrack, or doesn't (a video with "Play next episode automatically" off, the queue emptied
// since): that turn is told by the same answer, heard first (userAsked). The API client may have to ask the server for
// the user (its own copy is dropped at each change of the user's settings), which takes as long as it takes. In any
// other turn a Next is the user's, also one that names no player (a keyboard's or a remote's: inputManager.js v12.4 126).
function ownNextComes() {
    endNow = { n: keepPlayNumber(), newest: newestPlay, done: false }; // numbered here: a Stop from here on is after it
    Promise.resolve().then(function () { endNow = null; });
}

// At each getCurrentUser of an API client's, user its answer. Others may ask at an item's end too, as they hear of it
// (still-watching): Jellyfin's question is that turn's last (3578-3597).
function userAsked(self, args, user) {
    var end = endNow;
    if (end) {
        end.asked = user;
        user.then(function () {
            if (end.asked !== user) {
                return;
            }
            ownNext = end;
            setTimeout(function () {
                if (ownNext === end) {
                    ownNext = null;
                }
            }, 0);
        }, noop);
    }
}

// At a playbackcancelled: what ends the play it was made for runs within this turn's promises (2408-2415). No timer:
// a hidden page's comes late, and another play would go on meanwhile.
function noteCancelled() {
    var left = 20;
    (function next() {
        cancelling = left-- > 0;
        if (cancelling) {
            Promise.resolve().then(next);
        }
    })();
}

// The options a press's play goes on with. Jellyfin sets fullscreen as the play begins (2389), and reads it last once
// the play has failed (2413), in the turn it is cancelled in (2435): nothing else tells whose play a cancelled one is.
// begun: called at the first.
function pressOptions(n, options, begun) {
    var copy = copyOf(options || { fullscreen: true }), fullscreen = copy.fullscreen; // getDefaultPlayOptions
    if (!copy.aspectRatio || numberIn(copy.aspectRatio)) {
        copy.aspectRatio = playMark(n);
    } // else another plugin's mark: the number is told by the copy alone
    Object.defineProperty(copy, '__wcfPress', { value: n }); // not enumerable: copied nowhere
    return Object.defineProperty(copy, 'fullscreen', {
        configurable: true,
        enumerable: true,
        get: function () {
            if (cancelling) {
                playOver(n);
            }
            return fullscreen;
        },
        set: function (value) {
            begun();
            fullscreen = value;
        }
    });
}

// At a call of playbackManager's name, naming player or none: the item's end it is Jellyfin's own Next for, which names
// no player, or null. That end is over once the call has run: the fixes that step into nextTrack all ask.
function ownNextAsked(name, player) {
    var end = name === 'nextTrack' && !player ? ownNext : null;
    if (end) {
        Promise.resolve().then(function () { ownNext = null; });
    }
    return end;
}

// A call of one of those three (name; args: its arguments), run by run.
function numberPress(pm, name, args, run) {
    var end = ownNextAsked(name, args[0]);
    var item = playsHere(pm) && attempt(name, queueItemAsked, [pm, name, args[0]]), options = item && item.playOptions;
    if (!item || (options && options.aspectRatio === 'cover')) {
        return run();
    }
    var n = end ? end.n : keepPlayNumber(), made = false;
    var mine = item.playOptions = pressOptions(n, options, function () { made = true; });
    try {
        return run();
    } finally {
        item.playOptions = options;
        if (made) {
            ownPress = end || ownPress;
            presses = presses.concat(n).slice(-PRESSES_AT_MOST);
            (options ? PRESS_CHANGES : []).forEach(function (name) {
                if (name in mine) {
                    options[name] = mine[name];
                }
            });
        }
    }
}

// numberPress around those three. before(name): a fix's own step ahead of it.
function hookPresses(pm, before) {
    ['nextTrack', 'previousTrack', 'setCurrentPlaylistItem'].forEach(function (name) {
        chainMethod(pm, name, function (method) {
            return function () {
                var self = this, args = arguments;
                before(name);
                return numberPress(pm, name, args, function () { return method.apply(self, args); });
            };
        });
    });
}

// Whether play n is a press's.
function isPress(n) {
    return presses.indexOf(n) >= 0;
}

// Whether play n is Jellyfin's own next item.
function isOwnNext(n) {
    return !!n && n === ownPress.n;
}

// Whether that item is still to come.
function ownComing() {
    return !ownPress.done && ownPress.newest >= newestPlay;
}

// Whether play n goes no further: something newer has been picked, for Jellyfin's own since the item's end.
function isOutdone(n) {
    return isOwnNext(n) ? !ownComing() : isOlder(n);
}

// Play n comes to nothing.
function playOver(n) {
    if (isOwnNext(n)) {
        ownPress.done = true;
    }
    playSettled(n);
}

// ------------------------------------------------------------------ a number for each play: the hooks

// Whether a player is one of Jellyfin's that plays songs or videos: the ones a numbered play goes to.
function songOrVideoPlayer(player) {
    return jellyfinPlayer(player) && (player.canPlayMediaType('Audio') || player.canPlayMediaType('Video'));
}

// The plays numbered, from the first play after playbackManager is found, for the fixes that go by the numbers, which take
// them out (step 3): this step into play is the first, so under every fix's.
if (on['skipped-load'] || on['next-stop']) {
    onPlayerState(unnameLive);
    window.addEventListener('pagehide', closeLoading);
    window.addEventListener('pageshow', reopenPage);
    withPlaybackManager(function (pm) {
        chainMethod(pm, 'play', function (play) {
            return function () {
                return numberPlay(pm, play, this, arguments);
            };
        });
        if (!on['next-stop']) { // else with its own step there
            hookPresses(pm, noop);
        }
        onPlaybackEvent(pm, 'playbackcancelled', noteCancelled);
    });
}

// Jellyfin's own next item told from a press of Next, for those, next-twice and early-pause.
if (on['skipped-load'] || on['next-stop'] || on['next-twice'] || on['early-pause']) {
    withPlaybackManager(function (pm) {
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            // Only an item's end names what comes next in its state too (3463, 3574); a pick's or Next's own stop names
            // the item about to play. The next one's in another player, a second playbackstop follows its nextTrack,
            // with the same state (3602-3608).
            if (info && info.state && info.state.NextItem && !info.state.__wcfEnded) {
                info.state.__wcfEnded = true;
                ownNextComes();
            }
        });
    });
    whenSet('ApiClient', function (client) { // on its class: each server has an API client of its own
        afterMethod(Object.getPrototypeOf(client), 'getCurrentUser', null, userAsked);
    });
}

// Step 2, for those and server-wait.
if (on['skipped-load'] || on['next-stop'] || on['server-wait']) {
    withPlaybackManager(function (pm) {
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            // An item's end alone names what comes next in its state too (above); a pick's or Next's own stop names the
            // item about to play, asked about already (3643).
            var next = info && info.state && info.state.NextItem;
            askedAhead = (next && next.playOptions) || null;
            Promise.resolve().then(function () { askedAhead = null; });
            reported(info);
        });
    });
    onEachPlayer(numberAskedPlays);
}
