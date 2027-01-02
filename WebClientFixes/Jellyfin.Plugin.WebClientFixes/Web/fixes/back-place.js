// ================================================================== fix: back-place: jellyfin-android #2157
//
// Back puts you at the top of Home, and of any page Jellyfin has to build again, however far down you had scrolled.
// Home and the libraries are React routes in the modern layout, built again on every visit (asyncRoutes/user.ts 5-14,
// 19), and the older pages are kept three at a time (viewContainer.js 245). A page built again starts empty, and
// libraryMenu.js 816-817 scrolls to the top every page whose pageshow doesn't say it was restored: a React page's
// never does (Page.tsx 49), nor does an older page's built again (jellyfin-web v12.4). The browser puts a place back
// once, as the page is first drawn, and Home is still empty then.
// Here each history entry's place is kept as its own page scrolls, and as a link leaves it (by its key in the browser's
// Navigation API: Chromium 102, Firefox 147, Safari 26.2; without it the fix does nothing), with its address, the
// window's width, the tab open on the page, and a list's page of results and letter. Back or Forward to an entry left
// more than PLACE_NEAR down, or past the first tab, page of results or letter of its page (each put back first, in the
// sections below), at another address, makes a restore due: it takes the first pageshow at that address
// and scrolls there once, as soon as the page can be scrolled that far: in the first frame after it, or in the frame
// after a later change (seen live: Home and a show's page are tall enough 40 to 140 ms after Back, and
// change no more). A page that never gets that tall is scrolled as far as it goes once it has stopped changing for
// PLACE_STILL. From an early scroll until the page is still, the browser's scroll anchoring is off: a row that
// arrives above the place would move the page down by its height, though the place was counted with it. It gives up,
// with no late jump, at a touch, a click, the wheel or a key, at any navigation, as the page is hidden, once the page
// was scrolled some other way, or after PLACE_GIVE_UP. A page that gets too short for its place after an early
// scroll is put back again as soon as it can be. While a restore is due nothing is kept, so a second Back
// before the page loads loses no place. The same address as now is a dialog closing or another plugin's screen:
// nothing to put back. In the TV layout the focus scrolls the page: left alone, also when it is picked after a place
// was kept. So is Lyrics: it shows whatever song plays by then, and goes to the line being sung by itself (lyrics.js
// 211-229, 73-77).
// Checking: a page built again that couldn't reach its place in its first frame, judged once it is still (not in the
// first frame: a Jellyfin that puts the place back may do so a frame later), and so not scrolled before: there by
// itself is a clean pass; above its place, though it can be scrolled to it, is the bug. Watching (off): the page is
// left where it is until that bug is seen.
// The sections: the page and its place; a list's page of results and letter; the older pages' tabs; keeping a place;
// a restore, from the navigation to its end.
var PLACE_NEAR = 20, PLACE_STILL = 1000, PLACE_GIVE_UP = 10000, PLACES_KEPT = 50;
var PLACE_INPUTS = ['pointerdown', 'wheel', 'keydown'];
var places = null; // the entries' places by key, the last scrolled last (a Map: every browser with the API has it)
var placeShown = null; // the address the last page was shown for: until the next shows, the page up is that one's
var placeDue = null; // the restore under way
var placeStarts = null; // where the results on each /list page start, by page (a WeakMap)
var placeTried = null; // where the last trial scroll (placeReach) left the page: its scroll event comes a frame later

// ---- the page and its place
//
// Looked up by class name at every scroll: browsers keep that list until the document changes, where a selector
// walks a library's whole grid each time.

// The page shown: Jellyfin's older pages stay in the document, hidden; of two shown at once, while one takes the
// other's place, the later. null for none (DogEar's screens hide them all).
function shownPage() {
    var pages = document.getElementsByClassName('page');
    for (var i = pages.length - 1; i >= 0; i--) {
        if (pages[i].getClientRects().length) {
            return pages[i];
        }
    }
    return null;
}

// The panel of the tab open on a page that keeps its tabs side by side (Home, the older library pages). Not read from
// the header, whose tabs stay Home's on the modern library pages (libraryMenu.js 787-791).
function openPanel(page) {
    return page.getElementsByClassName('pageTabContent is-active')[0];
}

// That tab's number, null for a page without tabs.
function openTab(page) {
    var panel = openPanel(page);
    return panel ? panel.getAttribute('data-index') : null;
}

// The letter picked beside a list (alphaPicker.js), null for none. Each tab of an older library has its own letters.
function pickedLetter(page) {
    var on = (openPanel(page) || page).getElementsByClassName('alphaPickerButton-selected')[0];
    return on ? on.getAttribute('data-value') : null;
}

// Whether the results shown are past their first page: an older library's tab, whose pages are its own (its second one
// isn't put back), starts on the first when it is built again (movies.js 293).
function pastFirstResults(page) {
    var buttons = page.getElementsByClassName('btnPreviousPage');
    for (var i = 0; i < buttons.length; i++) {
        if (!buttons[i].disabled && buttons[i].getClientRects().length) {
            return true;
        }
    }
    return false;
}

// ---- a list's page of results and letter
//
// /list: a genre, studio, tag or folder, what Favorites' and Live TV's headings open. Built again it asks for its first
// page of results with no letter: where it was left is in its own variables (list.js 439-442), which only its buttons
// change. Every answer comes through the list's own fetchData before it is drawn, and says where it starts. With a
// restore due, the first is held back: the letter and Next are pressed on the buttons Jellyfin made for it, the list
// kept from asking at each press, and it is asked once more. So it is drawn once, where it was left.

// Each /list page as Jellyfin has built it, before it asks for anything.
function listBuilt(e) {
    var page = e.target, list = page.getElementsByClassName('itemsContainer')[0];
    if (!list || !list.fetchData || placeStarts.has(page) || hashRoute(window.location.href) !== '/list') {
        return;
    }
    var fetchList = list.fetchData, due = placeDue && placeDue.place.url === window.location.href ? placeDue : null, asked = false;
    placeStarts.set(page, 0);
    list.fetchData = function () {
        var again = asked;
        asked = true;
        return fetchList.call(list).then(function (answer) {
            return again || !due || !repairing('back-place') ? answer :
                turnList({ due: due, page: page, list: list, fetchList: fetchList }, answer, 2);
        }).then(function (answer) {
            placeStarts.set(page, answer && answer.StartIndex || 0);
            if (again) {
                keepPlace(); // another page of results or letter: the page may not have moved
            }
            return answer;
        });
    };
}

// The answer a list built again draws: this one when it is where the list was left, or the restore is over, else the
// next. First the letter, then the page of results: how many there are is known once the letter's answer is there. The
// last one stands in for one that is gone. tries: a press that changes nothing isn't made for ever.
function turnList(built, answer, tries) {
    var button = tries > 0 && built.due === placeDue && attempt('a list built again', pressToPlace, [built, answer]);
    return button ? built.fetchList.call(built.list).then(function (next) {
        return turnList(built, next, tries - 1);
    }) : answer;
}

// Presses what brings the list nearer its place, and returns it: undefined when nothing does.
function pressToPlace(built, answer) {
    var place = built.due.place, button, times = 1;
    if (place.letter && place.letter !== pickedLetter(built.page)) {
        button = built.page.querySelector('.alphaPickerButton[data-value="' + place.letter + '"]');
    } else {
        times = Math.floor((Math.min(place.start, answer.TotalRecordCount - 1) - answer.StartIndex) / answer.Items.length);
        button = times > 0 ? built.page.querySelector('.btnNextPage') : null;
    }
    if (!button) {
        return undefined;
    }
    built.list.refreshItems = function () {
        return new Promise(function () {}); // never done: Jellyfin would go to the top then, and focus the first card
    };
    try {
        while (times-- > 0) {
            button.click();
        }
    } finally {
        delete built.list.refreshItems;
    }
    built.due.turned = 'the page of results or letter it was left on';
    return button;
}

// ---- the older pages' tabs
//
// Home and the older libraries open on their first tab when they are built again, or on the one in their address.
// Jellyfin tells its own opening in two events at the tabs, which start that tab loading (emby-tabs.js): with a restore
// due for another tab both are stopped on their way, and that one is picked instead, as a click would. An older page is
// told as it shows (Live TV twice), so its tab is picked at its pageshow; Home after it, in the same step of the script.
function holdTab(e) {
    var due = placeDue, tabs = e.target;
    if (!due || due.tabPicked || !Number(due.place.tab) || String(e.detail.selectedTabIndex) === due.place.tab ||
        window.location.href !== due.place.url || !repairing('back-place') || !tabs.classList.contains('tabs-viewmenubar') ||
        !tabs.selectedIndex || !tabs.querySelector('.emby-tab-button[data-index="' + due.place.tab + '"]')) {
        return;
    }
    e.stopImmediatePropagation();
    if (!due.tabs && due.page) {
        Promise.resolve().then(function () {
            pickLeftTab(due);
        });
    }
    due.tabs = tabs;
}

function pickLeftTab(due) {
    if (due.tabs && !due.tabPicked) {
        due.tabPicked = true;
        due.turned = 'the tab it was left on';
        attempt('the tab a page was left on', function () {
            due.tabs.selectedIndex(Number(due.place.tab));
        });
    }
}

// ---- keeping a place

// Whether the page up is the one at this address, not still the one before it: shown for it, or a React page (none of
// those in .mainAnimatedPages, viewContainer.js) that stays as only the address's query changes (Favorites on Home).
function pageIsHere(page) {
    var here = window.location.href;
    return !placeShown || placeShown === here || (hashRoute(placeShown) === hashRoute(here) &&
        !page.parentNode.classList.contains('mainAnimatedPages'));
}

// An address's route, without the tab for the dashboard's user page: the one page that stays as its path changes
// (users/:userId/:tab, users/edit.tsx 24-26).
function hashRoute(url) {
    return routeOf(url.slice(url.indexOf('#'))).replace(/^(\/dashboard\/users\/[^/]+)\/.*/, '$1');
}

function setPlace(key, place) {
    places.delete(key); // to the end: the first is the one scrolled longest ago
    places.set(key, place);
}

function keepPlace() {
    var page = placeDue || layoutIs('tv') ? null : shownPage();
    var entry = page && pageIsHere(page) && window.navigation.currentEntry;
    if (!entry) {
        return;
    }
    setPlace(entry.key, {
        y: window.scrollY, url: entry.url, width: window.innerWidth, tab: openTab(page), letter: pickedLetter(page),
        start: placeStarts.get(page) || 0, past: pastFirstResults(page)
    });
    if (places.size > PLACES_KEPT) {
        places.delete(places.keys().next().value);
    }
}

// The page scrolled. A trial's own event is no scroll: a tap may have ended the restore since, and the top would be
// kept as the place. After an early scroll, a page not where that or the browser left it (due.at) was scrolled some
// other way, and the restore is over.
function placeScrolled() {
    var due = placeDue, now = window.scrollY;
    if (now === placeTried) {
        return;
    }
    placeTried = null;
    if (due && due.anchor !== null) {
        followCut(due);
        if (!nearPlace(now, due.at)) {
            endPlace();
        }
    }
    keepPlace();
}

function scrollToPlace(y) {
    window.scrollTo({ top: y, behavior: 'instant' });
}

// How near its place the page can be scrolled: tried, not worked out, and scrolled back, all in one step of the
// script, so nothing is drawn in between.
function placeReach(y) {
    var from = window.scrollY;
    scrollToPlace(y);
    var to = window.scrollY;
    scrollToPlace(from);
    placeTried = window.scrollY;
    return to;
}

// After an early scroll: a page got too short to stay where it was is where the browser left it, as far down as it
// goes; too short for its place, it is to be put back again. Worked out, not tried: a trial would stop a smooth scroll
// under way.
function followCut(due) {
    var lowest = document.documentElement.scrollHeight - window.innerHeight;
    if (lowest < due.at - PLACE_NEAR) {
        due.at = window.scrollY;
    }
    if (lowest < due.place.y - PLACE_NEAR) {
        due.put = false;
    }
}

function nearPlace(a, b) {
    return Math.abs(a - b) <= PLACE_NEAR;
}

// ---- a restore, from the navigation to its end

function placeNavigate(e) {
    if (e.navigationType === 'push') {
        keepPlace(); // a tab opened, or a tap that ended a restore, moved nothing
    }
    endPlace(); // whatever was due: any navigation is past it
    var to = e.destination, place = e.navigationType === 'traverse' ? places.get(to.key) : null;
    if (place && (place.y > PLACE_NEAR || place.start || place.letter || Number(place.tab)) && place.url === to.url &&
        to.url !== window.location.href && hashRoute(to.url) !== '/lyrics' && !layoutIs('tv')) {
        setPlace(to.key, place); // last again: nothing is kept as it is put back
        placeDue = {
            place: place, page: null, at: null, judged: false, still: null, frame: 0, put: false, anchor: null,
            turned: '', tabs: null, tabPicked: false,
            sizes: new window.ResizeObserver(placeChanged), changes: new window.MutationObserver(placeMutated)
        };
        placeDue.giveUp = setTimeout(endPlace, PLACE_GIVE_UP);
        hearPlace('addEventListener');
    }
}

// What a due restore listens to, all taken away as it ends.
function hearPlace(how) {
    document[how]('visibilitychange', placeHidden);
    window[how]('resize', placeChanged);
    PLACE_INPUTS.forEach(function (type) {
        window[how](type, endPlace, { capture: true, passive: true });
    });
}

function endPlace() {
    var due = placeDue;
    if (due) {
        placeDue = null;
        clearTimeout(due.giveUp);
        clearTimeout(due.still);
        window.cancelAnimationFrame(due.frame);
        if (due.anchor !== null) {
            document.documentElement.style.overflowAnchor = due.anchor;
        }
        due.sizes.disconnect();
        due.changes.disconnect();
        hearPlace('removeEventListener');
    }
}

function placeHidden() {
    if (document.hidden) {
        endPlace();
    }
}

// Each of Jellyfin's pages as it shows. With a restore due, the first at its address: watched for changes from here on.
function placePageShown(e) {
    var due = placeDue, page = e.target;
    if (!page.classList || !page.classList.contains('page')) {
        return;
    }
    placeShown = window.location.href;
    if (!due || due.page || window.location.href !== due.place.url) {
        return;
    }
    due.page = page;
    pickLeftTab(due);
    due.changes.observe(page, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    due.changes.observe(document.body, { childList: true }); // Jellyfin's spinner, added as it first shows
    hearParts(due);
    due.frame = window.requestAnimationFrame(function () {
        due.frame = 0;
        attempt('a page\'s first frame', placeDrawn, [due, !!(e.detail && e.detail.isRestored)]);
    });
    placeChanged();
}

// Jellyfin's spinner: one for all pages, none before it first shows.
function pageSpinner() {
    return document.getElementsByClassName('docspinner')[0];
}

// What comes later than the page: its parts, by their sizes (its own box doesn't grow with them, site.scss 88-90), and
// Jellyfin's spinner, once it has shown a first time (loading.ts). Hearing one again only starts the wait again.
function hearParts(due) {
    for (var part = due.page.firstElementChild; part; part = part.nextElementSibling) {
        due.sizes.observe(part);
    }
    var spinner = pageSpinner();
    if (spinner) {
        due.changes.observe(spinner, { attributes: true, attributeFilter: ['class'] });
    }
}

// Of the classes that change on a page only its own (shown, hidden) and a tab panel's (open, closed) count: its
// cards' change as their pictures load.
function placeMutated(records) {
    var due = placeDue;
    if (due && records.some(function (r) {
        var on = r.target;
        return r.type === 'childList' || on === due.page || on.classList.contains('pageTabContent') || on.classList.contains('docspinner');
    })) {
        hearParts(due);
        placeChanged();
    }
}

// Something changed: the page has to be still from now. With the fix on, and the place not put back yet, the next
// frame tries it: once a frame however many changes, the first frame having its own try. Looked at here, as the
// change is made: a frame later the page may be tall enough again, with the browser's scroll left as the only trace.
function placeChanged() {
    var due = placeDue;
    if (due && due.page) {
        clearTimeout(due.still);
        due.still = setTimeout(function () {
            if (due.put) {
                endPlace(); // at its place, and nothing more to come
            } else {
                attempt('a page once still', tryPlace, [due, true]);
            }
        }, PLACE_STILL);
        if (due.anchor !== null) {
            followCut(due);
        }
        if (!due.frame && !due.put && fixing('back-place')) {
            due.frame = window.requestAnimationFrame(function () {
                due.frame = 0;
                attempt('a page\'s later frame', tryPlace, [due, false]);
            });
        }
    }
}

// Shown, as wide as it was, on the tab, the page of results and the letter it was left on, and not loading
// (Jellyfin's spinner).
function placeReady(due) {
    var place = due.place, spinner = pageSpinner();
    return !(spinner && spinner.classList.contains('mdlSpinnerActive')) && due.page.getClientRects().length > 0 &&
        window.innerWidth === place.width && (place.tab === null || openTab(due.page) === place.tab) &&
        pastFirstResults(due.page) === place.past && (placeStarts.get(due.page) || 0) === place.start && pickedLetter(due.page) === place.letter;
}

// The page's first frame: where it is by then, and whether its place could be reached already. Then it isn't judged,
// whatever keeps it waiting: the browser alone may have put it back.
function placeDrawn(due, restored) {
    due.at = window.scrollY;
    due.judged = !restored && !nearPlace(placeReach(due.place.y), due.place.y);
    tryPlace(due, false);
}

// A frame of the page, or the page still: puts the place back if the page is ready for it. Still, that ends the
// restore; in a frame, it goes on until the page is still: for the anchoring, and for a page drawn shorter again.
// Still but not ready, or as far down as it goes already, it waits for the next change.
function tryPlace(due, still) {
    if (!placeReady(due)) {
        return;
    }
    var again = due.anchor !== null;
    if (again) {
        followCut(due); // cut since, and no change heard yet: sizes are told after a frame's scripts
    }
    var y = due.place.y, from = window.scrollY, judged = still && due.judged;
    if (nearPlace(from, y)) {
        endPlace();
        if (due.turned) {
            applied('back-place', routeOf(window.location.hash) + ': ' + due.turned);
        } else if (judged) {
            evidence('back-place', 'clean', routeOf(window.location.hash) + ': back at its place by itself');
        }
        return;
    }
    if (from > PLACE_NEAR && due.at !== null && !nearPlace(from, due.at)) {
        endPlace(); // scrolled since, with nothing in PLACE_INPUTS: a screen reader, a fling
        return;
    }
    var to = placeReach(y), reached = nearPlace(to, y);
    if (!reached && !(still && Math.abs(to - y) < Math.abs(from - y))) {
        return;
    }
    var went = routeOf(window.location.hash) + ': ' + Math.round(from) + ' to ' + Math.round(to) + ' px';
    if (still || !repairing('back-place')) {
        endPlace();
    } else {
        due.put = true;
        if (due.anchor === null) {
            due.anchor = document.documentElement.style.overflowAnchor;
            document.documentElement.style.overflowAnchor = 'none';
        }
    }
    if (judged && reached) { // from above it: from below, it could have been reached in the first frame
        bug('back-place', went);
    }
    if (repairing('back-place')) {
        scrollToPlace(y);
        due.at = window.scrollY;
        placeTried = null; // really moved: its events are the page's
        if (!again) {
            applied('back-place', went);
        }
    }
}

FIXES['back-place'] = function () {
    if (!window.navigation || !window.navigation.addEventListener) {
        return;
    }
    places = new Map();
    placeStarts = new WeakMap();
    window.addEventListener('scroll', placeScrolled, { passive: true });
    document.addEventListener('pageshow', placePageShown, true);
    document.addEventListener('pagebeforeshow', listBuilt, true);
    document.addEventListener('beforetabchange', holdTab, true);
    document.addEventListener('tabchange', holdTab, true);
    window.navigation.addEventListener('navigate', placeNavigate);
};
