// ================================================================== shared: a number for each play
//
// jellyfin-web ties no stream to the playbackManager.play that asked for it: of two picks made one after the other, a
// fix can't tell whose stream a player is handed. Here each play has a number, in the order it was asked for (as Shaka
// Player's operationId_ and librespot's play_request_id have it), carried in the one field playbackManager copies from
// a play to its stream, aspectRatio (playbackmanager.js v12.4 663 and 2761; to a player with a queue of its own, 2701).
// Only the video player reads that field, as it is handed the stream (htmlVideoPlayer/plugin.js v12.4 517), and the
// number is taken out before that:
// 1. At playbackManager.play (numberPlay, under every other step of the script's): the number is what the play's
//    options answer for aspectRatio once that call has returned. playbackManager reads it later (it waits for the
//    items first, 2139-2145, and copies it at 2353); another script's wrapper of play reads what was there, during the
//    call. Not for a play with something there (theme media's 'cover', another plugin's mark), nor one for another
//    device's player, which is handed the options themselves (2124).
// 2. Where playbackManager asks its players whether they can play the item (onPlayAsked: canPlayItem, 3060), which for
//    a play is just before it stops the current player for it (2638-2646). Refused there, the play ends with nothing
//    stopped or changed: the throw is caught where a play's failure is (2412), which only hides the spinner. An intro
//    played first has no options of the play's (2357): the number is read from the item picked (2353, 2366), and
//    given to the intro's.
// 3. As a player is handed the stream (takeNumber), where the number is taken out of it and of its item's options: an
//    item played again from the queue has none.
// A play with no number (Next, a queue entry, an item's end, any of the above) is as it was without them.
var PLAY_NUMBER = /^wcf-play-(\d+)$/;
var playsNumbered = 0; // the plays numbered so far
var newestPlay = 0; // the highest number playbackManager has chosen a player for, unless its play then failed
var newestHanded = false; // whether a player has been handed that one

function numberIn(value) {
    var m = typeof value === 'string' && PLAY_NUMBER.exec(value);
    return m ? +m[1] : 0;
}

function playMark(n) {
    return 'wcf-play-' + n;
}

// Whether play n is older than the newest one; if not, it is the newest.
function olderPlay(n) {
    if (n < newestPlay) {
        return true;
    }
    if (n > newestPlay) {
        newestPlay = n;
        newestHanded = false;
    }
    return false;
}

// Play n's stream is handed to a player.
function playHanded(n) {
    if (n && n === newestPlay) {
        newestHanded = true;
    }
}

// Step 1.
function numberPlay(pm, play, self, args) {
    var options = args[0], n = playsNumbered + 1, mark = playMark(n), real, inside = true;
    if (!options || typeof options !== 'object' || !playsHere(pm) || (options.aspectRatio && !numberIn(options.aspectRatio))) {
        return play.apply(self, args);
    }
    try {
        Object.defineProperty(options, 'aspectRatio', {
            configurable: true,
            enumerable: true,
            get: function () { return inside ? real : mark; },
            set: function (value) { real = value; }
        });
    } catch (e) {
        return play.apply(self, args); // options that can't be changed: a play with no number
    }
    playsNumbered = n;
    try {
        return afterSettling(function () {
            return play.apply(self, args);
        }, function () {
            if (n === newestPlay && !newestHanded) {
                newestPlay = 0; // it failed before a player had it: an older one still on its way may play
            }
        });
    } finally {
        inside = false;
    }
}

// The number of the play these options (a play's, as a player is asked whether it can play its item) are of, or 0.
// One found on the item picked is given to the options, an intro's, so that it goes on to the intro's stream.
function numberAsked(options) {
    var n = numberIn(options.aspectRatio), items = options.items || [];
    if (options.aspectRatio && !n) {
        return 0; // theme media, another plugin's mark
    }
    for (var i = 0; !n && i < items.length; i++) {
        n = numberIn(items[i] && items[i].playOptions && items[i].playOptions.aspectRatio);
    }
    if (n && !options.aspectRatio) {
        options.aspectRatio = playMark(n);
    }
    return n;
}

// Whether options are a play's, asked about for the first time (step 2): playbackManager gives a play's options
// isFirstItem as the play begins (2395), and asks about the options of an item that may come next too (3469, 3584),
// which have it only once the item has been played.
function firstAsked(options) {
    if (!options || !Object.prototype.hasOwnProperty.call(options, 'isFirstItem') || options.__wcfAsked) {
        return false;
    }
    try {
        Object.defineProperty(options, '__wcfAsked', { value: true }); // not enumerable: copied nowhere
    } catch (e) {
        return false;
    }
    return true;
}

// Step 2, for one of Jellyfin's players of songs or videos (mark: set on it): asked(n) for each numbered play
// playbackManager is about to choose a player for, once, whichever of the players is asked first. It answers true for
// a play that isn't to go on. Jellyfin's web players have no canPlayItem (a player without one can play the item,
// 3059-3062): they are given one that says so.
function onPlayAsked(player, mark, asked) {
    if (!player || player[mark]) {
        return;
    }
    player[mark] = true;
    var make = function (before) {
        return function (item, options) {
            var n = firstAsked(options) ? numberAsked(options) : 0;
            if (n && attempt('a player asked for an item', asked, [n]) === true) {
                throw new Error('Web Client Fixes: a play that another was picked after');
            }
            return before ? before.apply(this, arguments) : true;
        };
    };
    if (!chainMethod(player, 'canPlayItem', make)) {
        player.canPlayItem = make(null);
    }
}

// Step 3: the number of the stream a player is handed (the list, for a player with a queue of its own), taken out.
function takeNumber(stream) {
    var n = numberIn(stream.aspectRatio);
    if (n) {
        stream.aspectRatio = undefined;
        var item = stream.item || (stream.items || [])[stream.startIndex || 0];
        var asked = item && item.playOptions;
        if (asked && numberIn(asked.aspectRatio)) {
            asked.aspectRatio = undefined;
        }
    }
    return n;
}

// The plays numbered, from the first play after playbackManager is found, for the fixes that go by the numbers: this
// step into play is the first, so under every fix's.
if (on['skipped-load']) {
    withPlaybackManager(function (pm) {
        chainMethod(pm, 'play', function (play) {
            return function () {
                return numberPlay(pm, play, this, arguments);
            };
        });
    });
}
