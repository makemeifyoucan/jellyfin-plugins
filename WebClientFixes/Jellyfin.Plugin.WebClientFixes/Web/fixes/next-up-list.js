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
// Back. Play all's call, within its press too, asks from the first item, as Jellyfin does (762).
// Checking: one look settles it. A call without a start or a total is the bug (and repaired), one with both is
// Jellyfin's fix (fixed). Watching (off): the list is left as it is until the bug is seen.

// The list's page, from when it is about to show until the next page is: not by the address, which changes as a link is
// pressed, while the list may still be fetched again and is then kept as it is for Back.
var nextUpPage = null;
var nextUpPress = null; // the button being pressed, until the press is over: 'next', 'previous' or 'play'

function nextUpShowing(e) {
    var hash = window.location.hash;
    nextUpPage = routeOf(hash) === '/list' && /[?&]type=nextup(&|$)/.test(hash) ? e.target : null;
}

function nextUpPressed(e) {
    var button = nextUpPage && e.target && e.target.closest ? e.target.closest('.btnNextPage, .btnPreviousPage, .btnPlay') : null;
    if (button) {
        nextUpPress = button.classList.contains('btnPlay') ? 'play' : button.classList.contains('btnNextPage') ? 'next' : 'previous';
        setTimeout(function () { nextUpPress = null; }, 0);
    }
}

// Where the list's call starts: the place kept on its page, moved by the press the call is made in.
function nextUpStart(limit) {
    if (nextUpPress === 'play') {
        return 0;
    }
    var start = nextUpPage.__wcfNextUp || 0;
    if (nextUpPress) {
        start = nextUpPage.__wcfNextUp = Math.max(0, nextUpPress === 'next' ? start + limit : start - limit);
    }
    return start;
}

function nextUpAsked(client, args) {
    var options = args[0];
    if (!nextUpPage || !options) {
        return;
    }
    var hasStart = options.StartIndex !== undefined, hasTotal = options.EnableTotalRecordCount !== false;
    if (hasStart && hasTotal) {
        fixed('next-up-list', 'Jellyfin asks for the page and the total of the full Next Up list');
    } else if (!hasStart && !hasTotal && bug('next-up-list', 'the full Next Up list asked for without a start or a total')) {
        var from = nextUpStart(options.Limit || 0);
        args[0] = copyOf(options, { StartIndex: from, EnableTotalRecordCount: true });
        applied('next-up-list', 'asked for the full Next Up list from item ' + (from + 1) + ', with its total');
    }
}

FIXES['next-up-list'] = function () {
    document.addEventListener('viewbeforeshow', nextUpShowing, true);
    document.addEventListener('click', nextUpPressed, true);
    whenSet('ApiClient', function (client) { // on its class: each server has an API client of its own
        beforeMethod(Object.getPrototypeOf(client), 'getNextUpEpisodes', nextUpAsked);
    });
};
