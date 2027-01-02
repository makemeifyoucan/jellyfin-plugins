// ================================================================== fix: list-pick: jellyfin-web #8419, #5374
//
// A row picked in a list of songs or episodes (an album's page, a library's Songs, Play all from here) is played as
// playbackManager.play({ ids: <every row's id>, startIndex: <the picked row's place> }) (jellyfin-web v12.4
// shortcuts.js 61-73, MoreCommandsButton.tsx 24-58). play fetches those items anew and starts the one at that place
// (playbackmanager.js 2134-2158). So an item the server leaves out of its answer (deleted since, on this page or
// elsewhere, the page keeping its row; a missing episode, ExcludeLocationTypes 154) shifts the place: the item after
// the picked one plays. And it asks for 300 items at most (150): from the 301st row on nothing plays (2152 throws).
// Seen live on 12.4. Here, for a pick past the 300th, play is handed the 300 ids around it; and the place is counted
// again from the server's answers to play's own requests, before play goes on. Not by fetching the items first and
// handing play those: what else steps into play (stale-player, DogEar) would hear of the pick a round trip late.
// Left alone: another device's player and a SyncPlay group, whose queue the server puts together.
// A playlist's page and a list page (All songs in Favourites) fetch their list anew at the pick, and hand play its items
// with the picked row's place (shortcuts.js 40-58): one that changed since it was shown, on another device say, plays
// what is at that place now. Seen live on 12.4. Play never hears which row was picked, so the row is noted at the click
// (its menu's too), the rows as the list is fetched for the pick (the list's own fetchData, wrapped at that click), and
// the place is the picked item's among those fetched: play is handed that very array, so of two picks made while their
// lists load, each has its own row. Not checked: play handed the right place doesn't show whether it still needs it.
var LIST_ASKED = 300; // the items play asks the server for
var LIST_BEFORE = 50; // for a pick past them, how many before it are asked for: what Previous goes back through

// A play of a list's ids from a place past the first, in one of this device's players: its options, copied, with the
// ids to ask for and the picked one's place among them; null for any other play.
function pickedInList(options) {
    var ids = options && options.ids, at = options && options.startIndex;
    if (!Array.isArray(ids) || options.items || !(at > 0 && at < ids.length)) {
        return null;
    }
    // The first 300 for a pick among them, whichever it is: the same queue, which keeps Repeat (repeat-mode).
    var from = at < LIST_ASKED ? 0 : Math.min(at - LIST_BEFORE, ids.length - LIST_ASKED);
    return copyOf(options, { ids: ids.slice(from, from + LIST_ASKED), startIndex: at - from });
}

// Where the item picked at place at of a list's ids is among those answered (the same copy, of an item held twice); gone
// itself, where the first after it that is still there is, or with none, the last.
function placeAmong(answered, ids, at) {
    var places = function (list, id) {
        return list.map(function (other, n) { return other === id ? n : -1; }).filter(function (n) { return n >= 0; });
    };
    var id = ids.slice(at).find(function (other) { return answered.indexOf(other) >= 0; }), found = places(answered, id);
    var copy = places(ids, id).indexOf(ids.indexOf(id, at));
    return found.length ? found[Math.min(copy, found.length - 1)] : Math.max(0, answered.length - 1);
}

// Counts the picked item's place again among the ids answered, put in the order play puts their items in
// (sortItemsIfNeeded, 1843-1850).
function countPlace(options, answered) {
    var at = options.startIndex, ids = options.ids;
    if (answered.some(function (id) { return ids.indexOf(id) < 0; })) {
        return; // ids written another way than the server's: play leaves the items in the server's order
    }
    answered.sort(function (a, b) { return ids.indexOf(a) - ids.indexOf(b); });
    options.startIndex = placeAmong(answered, ids, at);
    if (options.startIndex !== at) {
        applied('list-pick', 'started the item picked in a list ' + (at - options.startIndex) + ' places before its row\'s: the server answered fewer items');
    }
}

// ApiClient.getItems while play asks for the list's items (40 ids a request, getItems.ts 8, all made before the first
// is answered): each answer noted, the place counted again with the last, before play hears of it.
function noteAnswers(options, getItems) {
    var waiting = 0, answered = [];
    var note = function (items) {
        items.forEach(function (item) {
            answered.push(item.Id);
        });
        waiting--;
        if (!waiting) {
            countPlace(options, answered);
        }
    };
    return function () {
        waiting++;
        return getItems.apply(this, arguments).then(function (result) {
            attempt('ApiClient.getItems', note, [result.Items]);
            return result;
        });
    };
}

// ---- A list fetched anew at the pick

var rowPicked = null; // the row last clicked, or whose menu was opened
var rowPicks = new WeakMap(); // the items a list was fetched with for a pick: the list's ids as shown, and the row's place

// At a click, or a menu opened, on a row of a list its page fetches anew.
function noteRow(e) {
    var row = e.target && e.target.closest && e.target.closest('[data-id]'), list = row && row.closest('.itemsContainer');
    if (list && list.fetchData) {
        rowPicked = row;
        if (!list.fetchData.__wcfListPick) {
            chainMethod(list, 'fetchData', fetchedForPick, '__wcfListPick');
        }
    }
}

// A list's fetchData: a pick's names options (with a StartIndex when it is to queue), the page's own none
// (emby-itemscontainer.js 372). Jellyfin has counted the row's place just before (shortcuts.js 21-38).
function fetchedForPick(fetchData) {
    return function (query) {
        var result = fetchData.apply(this, arguments);
        if (query && query.StartIndex === undefined && rowPicked && this.contains(rowPicked)) {
            attempt('a list\'s fetchData', notePick, [rowPicked, result]);
        }
        return result;
    };
}

function notePick(row, result) {
    var rows = Array.from(row.parentNode.querySelectorAll((row.classList.length ? '.' + row.classList[0] : '') + '[data-id]'));
    var pick = { at: rows.indexOf(row), ids: rows.map(function (r) { return r.getAttribute('data-id'); }) };
    result.then(function (r) { rowPicks.set(r.Items, pick); }).catch(noop); // before the pick hears of it
}

// A play of a list fetched for a pick: its options, copied, with the picked item's place. Null for any other play, or
// where that is the place it has.
function pickedAgain(options) {
    var pick = options && rowPicks.get(options.items), at = pick && pick.at;
    if (!pick || !options.items.length || options.startIndex !== at || (options.items[at] && options.items[at].Id === pick.ids[at])) {
        return null;
    }
    return copyOf(options, { startIndex: placeAmong(options.items.map(function (i) { return i.Id; }), pick.ids, at) });
}

function hookListPicks(pm) {
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            if (!playsHere(pm)) {
                return play.apply(this, arguments);
            }
            var again = attempt('playbackManager.play', pickedAgain, [options]);
            if (again) {
                applied('list-pick', 'started the item picked in a list that had changed since it was shown');
                return play.call(this, again);
            }
            var list = attempt('playbackManager.play', pickedInList, [options]), api = window.ApiClient;
            if (!list || !api || typeof api.getItems !== 'function') {
                return play.apply(this, arguments);
            }
            if (options.startIndex >= LIST_ASKED) {
                applied('list-pick', 'started item ' + (options.startIndex + 1) + ' of a list of ' + options.ids.length);
            }
            return whileSwapped(api, 'getItems', function (getItems) {
                return noteAnswers(list, getItems);
            }, play.bind(this, list)); // play makes its requests before it returns
        };
    }, '__wcfListPick');
}

FIXES['list-pick'] = function () {
    ['click', 'contextmenu'].forEach(function (type) {
        document.addEventListener(type, noteRow, true);
    });
    withPlaybackManager(hookListPicks);
};
