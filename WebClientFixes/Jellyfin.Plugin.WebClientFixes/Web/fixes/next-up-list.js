// ================================================================== fix: next-up-list: jellyfin-web #8844
//
// The full Next Up list (the home screen's Next Up heading) stops after its first page, says "0-0 of 0" and has no
// button to the next one. Its request (list.js v12.4 255-267, getItems) carries the page's Limit but no StartIndex,
// and asks for no total (EnableTotalRecordCount=false), so the paging drawn from the answer (updatePaging, 480-503)
// takes the list for empty. Every other list on that page sends both. Jellyfin's fix (#8844) is due in 12.5. Seen live on
// 12.4: it takes more shows in Next Up than the page size of a library, 100 unless changed.
// Here that request asks for the total, which brings Jellyfin's own Next and Previous buttons, and for the page they
// lead to. The place itself is Jellyfin's own (query.StartIndex, 448), out of reach, but it only moves by the Limit as
// those buttons are pressed, and the request goes out within the press (461-479, refreshItems, fetchData; the API
// client calls fetch at once): so it is kept here too, on the list's page, which Jellyfin keeps with its own place for
// Back. A request sent within a press of Play all asks from the first item, as Jellyfin does (762); one sent on its
// own (after a video, or a lost connection) for the page shown.
// Checking: one look settles it. A request without a start or a total is the bug (and repaired), one with both is
// Jellyfin's fix (fixed). Watching (off): the list is left as it is until the bug is seen.
var nextUpPage = null; // the list's page, while it is the one shown
var nextUpPress = null; // the button being pressed, until the press is over: 'next', 'previous' or 'play'

function nextUpList() {
    var hash = window.location.hash;
    return routeOf(hash) === '/list' && /[?&]type=nextup(&|$)/.test(hash);
}

function nextUpPressed(e) {
    var button = nextUpList() && e.target && e.target.closest ? e.target.closest('.btnNextPage, .btnPreviousPage, .btnPlay') : null;
    if (button) {
        nextUpPress = button.classList.contains('btnPlay') ? 'play' : button.classList.contains('btnNextPage') ? 'next' : 'previous';
        setTimeout(function () { nextUpPress = null; }, 0);
    }
}

// Where the list's request starts: the place kept on its page, moved by the press the request is sent in.
function nextUpStart(limit) {
    if (!nextUpPage || nextUpPress === 'play') {
        return 0;
    }
    var start = nextUpPage.__wcfNextUp || 0;
    if (nextUpPress) {
        start = nextUpPage.__wcfNextUp = Math.max(0, nextUpPress === 'next' ? start + limit : start - limit);
    }
    return start;
}

function nextUpAddress(method, url) {
    if (url.indexOf('/Shows/NextUp?') < 0 || !nextUpList()) {
        return;
    }
    var hasStart = /[?&]StartIndex=/.test(url), hasTotal = !/[?&]EnableTotalRecordCount=false/.test(url);
    if (hasStart && hasTotal) {
        fixed('next-up-list', 'Jellyfin asks for the page and the total of the full Next Up list');
    } else if (!hasStart && !hasTotal && bug('next-up-list', 'the full Next Up list asked for without a start or a total')) {
        var from = nextUpStart(+(/[?&]Limit=(\d+)/.exec(url) || [])[1] || 0);
        applied('next-up-list', 'asked for the full Next Up list from item ' + (from + 1) + ', with its total');
        return url.replace('EnableTotalRecordCount=false', 'EnableTotalRecordCount=true&StartIndex=' + from);
    }
}

FIXES['next-up-list'] = function () {
    document.addEventListener('viewshow', function (e) {
        nextUpPage = nextUpList() ? e.target : null;
    }, true);
    document.addEventListener('click', nextUpPressed, true);
    onRequestUrl(nextUpAddress);
};
