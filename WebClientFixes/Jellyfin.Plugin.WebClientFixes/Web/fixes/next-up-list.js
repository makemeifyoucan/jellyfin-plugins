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
// Back. Play all's call, within its press too, asks from the first item, as Jellyfin does (762). A list grown shorter
// than its page's start (the last show on it watched) would come back empty, and with no more than one page left without
// a button: it is asked for once more, from the last page there is.
// Checking: one look settles it. A call without a start or a total is the bug (and repaired), one with both is
// Jellyfin's fix (fixed). Watching (off): the list is left as it is until the bug is seen.

// The list's page, from when it is about to show until the next page is: not by the address, which changes as a link is
// pressed, while the list may still be fetched again and is then kept as it is for Back.
var nextUpPage = null;
var nextUpPress = null; // the button pressed ('next', 'previous' or 'play'), until its call is made or the press is over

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
    var press = nextUpPress, start = nextUpPage.__wcfNextUp || 0;
    nextUpPress = null; // one call a press: the list may be fetched again by itself before the press's timer
    if (press === 'play') {
        return 0;
    }
    if (press) {
        start = nextUpPage.__wcfNextUp = Math.max(0, press === 'next' ? start + limit : start - limit);
    }
    return start;
}

// The options the list's call should have had, or nothing for a call that is right, or not the list's.
function nextUpOptions(options) {
    if (!nextUpPage || !options) {
        return;
    }
    var hasStart = options.StartIndex !== undefined, hasTotal = options.EnableTotalRecordCount !== false;
    if (hasStart && hasTotal) {
        fixed('next-up-list', 'Jellyfin asks for the page and the total of the full Next Up list');
    } else if (!hasStart && !hasTotal && bug('next-up-list', 'the full Next Up list asked for without a start or a total')) {
        var from = nextUpStart(options.Limit || 0);
        applied('next-up-list', 'asked for the full Next Up list from item ' + (from + 1) + ', with its total');
        return copyOf(options, { StartIndex: from, EnableTotalRecordCount: true });
    }
}

// ApiClient.getNextUpEpisodes.
function nextUpCall(method) {
    return function (options) {
        var client = this, page = nextUpPage, asked = attempt('the full Next Up list', nextUpOptions, [options]);
        if (!asked) {
            return method.apply(client, arguments);
        }
        return method.call(client, asked).then(function (answer) {
            if (!asked.StartIndex || answer.Items.length) {
                return answer;
            }
            // From the page the list is on by now, if a button was pressed since; kept there once it has come.
            var was = page.__wcfNextUp, to = Math.min(was, Math.max(0, Math.ceil(answer.TotalRecordCount / asked.Limit) - 1) * asked.Limit);
            return method.call(client, copyOf(asked, { StartIndex: to })).then(function (again) {
                if (page.__wcfNextUp === was) {
                    page.__wcfNextUp = to;
                }
                return again;
            });
        });
    };
}

FIXES['next-up-list'] = function () {
    document.addEventListener('viewbeforeshow', nextUpShowing, true);
    document.addEventListener('click', nextUpPressed, true);
    whenSet('ApiClient', function (client) { // on its class: each server has an API client of its own
        chainMethod(Object.getPrototypeOf(client), 'getNextUpEpisodes', nextUpCall);
    });
};
