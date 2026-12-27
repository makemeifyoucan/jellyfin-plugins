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
var nextUpPage = null; // the page last shown: the list's, while the address is
var nextUpPress = null; // the button being pressed, until the press is over

function nextUpList() {
    var hash = window.location.hash;
    return routeOf(hash) === '/list' && /[?&]type=nextup(&|$)/.test(hash);
}

function nextUpPressed(e) {
    var button = nextUpList() && e.target && e.target.closest ? e.target.closest('.btnNextPage, .btnPreviousPage, .btnPlay') : null;
    if (button) {
        nextUpPress = button.classList;
        setTimeout(function () { nextUpPress = null; }, 0);
    }
}

// Where the list's request starts: the place kept on its page, moved by the press the request is sent in.
function nextUpStart(limit) {
    var start = nextUpPage && nextUpPage.__wcfNextUp || 0;
    if (nextUpPress) {
        if (nextUpPress.contains('btnPlay')) {
            return 0;
        }
        start = Math.max(0, start + (nextUpPress.contains('btnNextPage') ? limit : -limit));
        nextUpPress = null; // one press, one move
        if (nextUpPage) {
            nextUpPage.__wcfNextUp = start;
        }
    }
    return start;
}

function nextUpAddress(method, url) {
    if (url.indexOf('/Shows/NextUp?') < 0 || !nextUpList()) {
        return;
    }
    var noTotal = /([?&]EnableTotalRecordCount=)false/, start = /[?&]StartIndex=/.test(url);
    if (start && !noTotal.test(url)) {
        fixed('next-up-list', 'Jellyfin asks for the page and the total of the full Next Up list');
    } else if (!start && noTotal.test(url) && bug('next-up-list', 'the full Next Up list asked for without a start or a total')) {
        var from = nextUpStart(+(/[?&]Limit=(\d+)/.exec(url) || [])[1] || 0);
        applied('next-up-list', 'asked for the full Next Up list from item ' + (from + 1) + ', with its total');
        return url.replace(noTotal, '$1true&StartIndex=' + from);
    }
}

FIXES['next-up-list'] = function () {
    document.addEventListener('viewshow', function (e) {
        nextUpPage = e.target;
    }, true);
    document.addEventListener('click', nextUpPressed, true);
    onRequestUrl(nextUpAddress);
};
