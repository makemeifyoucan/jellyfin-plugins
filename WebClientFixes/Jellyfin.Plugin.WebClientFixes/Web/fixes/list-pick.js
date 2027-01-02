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
// (its menu's too), and the place is the picked item's among those fetched. Not checked: play handed the right place doesn't show
// whether it still needs it.
var LIST_ASKED = 300; // the items play asks the server for
var LIST_BEFORE = 50; // for a pick past them, how many before it are asked for: what Previous goes back through

// A play of a list's ids from a place past the first, in one of this device's players: its options, copied, with the
// ids to ask for and the picked one's place among them; null for any other play.
function pickedInList(pm, options) {
    var ids = options && options.ids, at = options && options.startIndex;
    if (!Array.isArray(ids) || options.items || !(at > 0 && at < ids.length) || !playsHere(pm)) {
        return null;
    }
    // The first 300 for a pick among them, whichever it is: the same queue, which keeps Repeat (repeat-mode).
    var from = at < LIST_ASKED ? 0 : Math.min(at - LIST_BEFORE, ids.length - LIST_ASKED);
    return copyOf(options, { ids: ids.slice(from, from + LIST_ASKED), startIndex: at - from });
}

// Counts the picked item's place again: places, each answered item's place among the ids asked for, the order play
// puts them in (sortItemsIfNeeded, 1843-1850).
function countPlace(options, places) {
    if (places.indexOf(-1) >= 0) {
        return; // ids written another way than the server's: play leaves the items in the server's order
    }
    var at = options.startIndex, first = options.ids.indexOf(options.ids[at]); // an item listed twice is answered once
    var before = places.filter(function (p) { return p < first; }).length;
    // The picked item, or, gone itself, the next; with none asked for after it, the last.
    options.startIndex = Math.max(0, Math.min(before, places.length - 1));
    if (options.startIndex !== at) {
        applied('list-pick', 'started the item picked in a list ' + (at - options.startIndex) + ' places before its row\'s: the server answered fewer items');
    }
}

// ApiClient.getItems while play asks for the list's items (40 ids a request, getItems.ts 8, all made before the first
// is answered): each answer noted, the place counted again with the last, before play hears of it.
function noteAnswers(options, getItems) {
    var waiting = 0, places = [];
    var note = function (items) {
        items.forEach(function (item) {
            places.push(options.ids.indexOf(item.Id));
        });
        waiting--;
        if (!waiting) {
            countPlace(options, places);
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

var rowPicked = null; // the row last clicked, or whose menu was opened: the list's ids as shown, and its place

// At a click: the rows as the pick counts them (shortcuts.js 21-38), in a list its page fetches anew.
function noteRow(e) {
    var target = e.target, row = target && target.closest && target.closest('[data-id]'), list = row && row.closest('.itemsContainer');
    if (list && list.fetchData) {
        var rows = Array.prototype.filter.call(row.parentNode.querySelectorAll('[data-id]'), function (r) {
            return !row.classList.length || r.classList.contains(row.classList[0]);
        });
        rowPicked = { at: rows.indexOf(row), ids: rows.map(function (r) { return r.getAttribute('data-id'); }) };
    } else if (!target || !target.closest || !target.closest('.dialogContainer')) { // a choice in the row's menu is the row's
        rowPicked = null;
    }
}

// A play of a list's items from the place of the row picked: its options, copied, with the place of that row's item
// among them (of the same copy, where the list has it twice); where it is gone, of the first after it that is there
// still, or with none, the last. Null where that is the place it has.
function pickedAgain(options) {
    var items = options && options.items, at = options && options.startIndex, row = rowPicked;
    rowPicked = null;
    if (!Array.isArray(items) || !items.length || options.ids || !row || row.at !== at || (items[at] && items[at].Id === row.ids[at])) {
        return null;
    }
    var id = row.ids.slice(at).filter(function (other) { return items.some(function (item) { return item.Id === other; }); })[0];
    var copies = [], before = row.ids.slice(0, row.ids.indexOf(id, at)).filter(function (other) { return other === id; }).length;
    items.forEach(function (item, n) {
        if (item.Id === id) {
            copies.push(n);
        }
    });
    return copyOf(options, { startIndex: copies.length ? copies[Math.min(before, copies.length - 1)] : items.length - 1 });
}

function hookListPicks(pm) {
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            var again = attempt('playbackManager.play', pickedAgain, [options]);
            if (again) {
                applied('list-pick', 'started the item picked in a list that had changed since it was shown');
                return play.call(this, again);
            }
            var list = attempt('playbackManager.play', pickedInList, [pm, options]), api = window.ApiClient;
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
