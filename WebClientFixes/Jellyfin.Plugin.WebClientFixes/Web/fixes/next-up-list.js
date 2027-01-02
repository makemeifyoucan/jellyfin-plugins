// ================================================================== fix: next-up-list: jellyfin-web #8844
//
// The full Next Up list (the home screen's Next Up heading) stops after its first page, says "0-0 of 0" and has no
// button to the next one. Its request (list.js v12.4 255-267, getItems) carries the page's Limit but no StartIndex,
// and asks for no total (EnableTotalRecordCount=false), so the paging drawn from the answer (updatePaging, 480-503)
// takes the list for empty. Every other list on that page sends both. Jellyfin's fix (#8844) is due in 12.5. Seen live on
// 12.4: it takes more shows in Next Up than the page size of a library, 100 unless changed.
// Here the list's call of the API client's getNextUpEpisodes asks for the total, which brings Jellyfin's own Next and
// Previous buttons, and for the page they lead to. Changed in the call, not in the request: the API client sends one that
// got no answer again with the address it had. The place itself is Jellyfin's own (query.StartIndex, 448), out of
// reach, but it only moves by the Limit as those buttons are pressed, and the call is made within the press (461-479,
// refreshItems, fetchData): so it is kept here too, on the list's page, which Jellyfin keeps with its own place for
// Back; a page that never comes leaves it at the page shown. Play all's call, within its press too, asks from the
// first item, as Jellyfin does (762). A list grown shorter than its page's start (the last show on it watched) would
// come back empty, and with no more than one page left without a button: it is asked for once more, from the last page
// there is.
// Checking: one look settles it. A call without a start or a total is the bug (and repaired), one with both is
// Jellyfin's fix (fixed). Watching (off): the list is left as it is until the bug is seen.

// The list's page, from when it is about to show until the next page is: not by the address, which changes as a link is
// pressed, while the list may still be fetched again and is then kept as it is for Back.
var nextUpPage = null;
// The pages pressed for, Next less Previous, or 'play', until the call is made or the press is over: back-place presses
// Next several times for one call.
var nextUpPress = 0;

function nextUpShowing(e) {
    var hash = window.location.hash;
    nextUpPage = routeOf(hash) === '/list' && /[?&]type=nextup(&|$)/.test(hash) ? e.target : null;
}

function nextUpPressed(e) {
    var button = nextUpPage && e.target && e.target.closest ? e.target.closest('.btnNextPage, .btnPreviousPage, .btnPlay') : null;
    if (button) {
        nextUpPress = button.classList.contains('btnPlay') ? 'play' : (Number(nextUpPress) || 0) + (button.classList.contains('btnNextPage') ? 1 : -1);
        setTimeout(function () { nextUpPress = 0; }, 0);
    }
}

// The place of the list on its page: shown, where the answer last drawn starts; wanted, where the next call does (a
// press moves it, ahead of the answer); presses, how many moved it.
function nextUpPlace() {
    return nextUpPage.__wcfNextUp || (nextUpPage.__wcfNextUp = { shown: 0, wanted: 0, presses: 0 });
}

// A call of the API client's made by the list's page without a start or a total: the list's place, moved by the press the
// call is made in, or 'play' for Play all's. Nothing for any other call.
function nextUpAsking(options) {
    if (!nextUpPage || !options) {
        return;
    }
    var hasStart = options.StartIndex !== undefined, hasTotal = options.EnableTotalRecordCount !== false;
    if (hasStart && hasTotal) {
        fixed('next-up-list', 'Jellyfin asks for the page and the total of the full Next Up list');
    } else if (!hasStart && !hasTotal && bug('next-up-list', 'the full Next Up list asked for without a start or a total')) {
        var press = nextUpPress, place = nextUpPlace(), limit = options.Limit || 0;
        nextUpPress = 0; // one call a press: the list may be fetched again by itself before the press's timer
        if (press === 'play') {
            return press;
        }
        if (press) {
            place.presses++;
            place.wanted = Math.max(0, place.wanted + press * limit);
        }
        return place;
    }
}

// The list's answer from its place, ask(start) making the call. Once it is in, or lost, the place is the page shown,
// unless a button was pressed since.
function nextUpAnswer(place, limit, ask) {
    var from = place.wanted, presses = place.presses;
    var settle = function () {
        if (place.presses === presses) {
            place.wanted = place.shown;
        }
    };
    return ask(from).then(function (answer) {
        if (!from || answer.Items.length) {
            return answer;
        }
        from = Math.min(place.wanted, Math.max(0, Math.ceil(answer.TotalRecordCount / limit) - 1) * limit);
        return ask(from);
    }).then(function (answer) {
        place.shown = from;
        settle();
        return answer;
    }, function (e) {
        settle();
        throw e;
    });
}

// ApiClient.getNextUpEpisodes.
function nextUpCall(method) {
    return function (options) {
        var client = this, place = attempt('the full Next Up list', nextUpAsking, [options]);
        if (!place) {
            return method.apply(client, arguments);
        }
        var ask = function (from) {
            applied('next-up-list', 'asked for the full Next Up list from item ' + (from + 1) + ', with its total');
            return method.call(client, copyOf(options, { StartIndex: from, EnableTotalRecordCount: true }));
        };
        return place === 'play' ? ask(0) : nextUpAnswer(place, options.Limit, ask);
    };
}

FIXES['next-up-list'] = function () {
    document.addEventListener('viewbeforeshow', nextUpShowing, true);
    document.addEventListener('click', nextUpPressed, true);
    whenSet('ApiClient', function (client) { // on its class: each server has an API client of its own
        chainMethod(Object.getPrototypeOf(client), 'getNextUpEpisodes', nextUpCall);
    });
};
