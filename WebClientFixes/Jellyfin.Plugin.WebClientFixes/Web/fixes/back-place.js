// ================================================================== fix: back-place: jellyfin-android #2157
//
// Back puts you at the top of Home, and of any page Jellyfin has to build again, however far down you had scrolled.
// Home and the libraries are React routes in the modern layout, built again on every visit (asyncRoutes/user.ts 5-14,
// 19), and the older pages are kept three at a time (viewContainer.js 245). A page built again starts empty, and
// libraryMenu.js 816-817 scrolls to the top every page whose pageshow doesn't say it was restored: a React page's
// never does (Page.tsx 49), nor does an older page's built again (jellyfin-web v12.4). The browser puts a place back
// once, as the page is first drawn, and Home is still empty then.
// Here each history entry's place is kept as its own page scrolls, as a link leaves it, as Back or Forward leaves it
// once another tab was picked on it, and as a list answers someone's letter, Next or Previous (by its key in the browser's
// Navigation API: Chromium 102, Firefox 147, Safari 26.2; without it the fix does nothing), with its address, the
// window's width, the tab open on the page, and a list's page of results and letter. Back or Forward to an entry left
// more than PLACE_NEAR down, or of a page with tabs or a list (its tab, or its page of results and letter, put back
// first: back-view.js), at another address, makes a restore due: it takes the first pageshow at that address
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
// itself is a clean pass; above its place, though it can be scrolled to it, is the bug. So is a tab, or a list's page of
// results or letter, other than the one left. Watching (off): the page is left as it is until that bug is seen.
// The sections: the page and its place; keeping a place; a restore, from the navigation to its end. A list's page of
// results and letter, and the older pages' tabs, are in back-view.js.
var PLACE_NEAR = 20, PLACE_STILL = 1000, PLACE_GIVE_UP = 10000, PLACES_KEPT = 50;
var PLACE_INPUTS = ['pointerdown', 'wheel', 'keydown'];
var places = null; // the entries' places by key, the last scrolled last (a Map: every browser with the API has it)
var placeShown = null; // the address the last page was shown for: until the next shows, the page up is that one's
var placeDue = null; // the restore under way
var placePicked = false; // a tab, letter or page of results was picked on the page: to be kept, though nothing scrolled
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
    var letters = (openPanel(page) || page).getElementsByClassName('alphaPicker')[0]; // above the cards: soon found
    var on = letters && letters.getElementsByClassName('alphaPickerButton-selected')[0];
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

// ---- keeping a place

// What is shown of a page, other than how far down: of a list what it last answered, not what was pressed since. start: where a list's page of results starts, none for other pages.
function pageView(page) {
    var list = placeLists.get(page);
    return {
        width: window.innerWidth, tab: openTab(page), letter: list ? list.letter : pickedLetter(page), start: list && list.start,
        past: pastFirstResults(page)
    };
}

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
    setPlace(entry.key, Object.assign({ y: window.scrollY, url: entry.url }, pageView(page)));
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

// What the log and the server are told: the page, and what of it.
function placeAt(what) {
    return routeOf(window.location.hash) + ': ' + what;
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
    // A tap that ended a restore moved nothing. As Back or Forward leaves the page only what was picked on it is kept: a
    // tap on Back before it is whole has ended its restore too, and it would lose the place still to be put back.
    if (e.navigationType === 'push' || placePicked) {
        keepPlace();
    }
    placePicked = false;
    endPlace(); // whatever was due: any navigation is past it
    var to = e.destination, place = e.navigationType === 'traverse' ? places.get(to.key) : null;
    // A dialog closing (an entry of its own, dialogHelper.js 185): what was kept under it is the page's.
    var over = to.url === window.location.href && places.get(window.navigation.currentEntry.key);
    if (place && over) {
        setPlace(to.key, over);
    }
    if (place && (place.y > PLACE_NEAR || place.start !== undefined || place.tab !== null) && place.url === to.url &&
        to.url !== window.location.href && hashRoute(to.url) !== '/lyrics' && !layoutIs('tv')) {
        setPlace(to.key, place); // last again: nothing is kept as it is put back
        placeDue = {
            place: place, page: null, at: null, judged: false, still: null, frame: 0, put: false, anchor: null,
            turned: false, tabs: null,
            sizes: new window.ResizeObserver(placeChanged), changes: new window.MutationObserver(placeMutated)
        };
        placeDue.giveUp = setTimeout(endPlace, PLACE_GIVE_UP);
        hearPlace('addEventListener');
    }
}

// A tab, a letter or a page of results pressed by someone: also with no touch or key before it (a screen reader). Kept
// once the page shows it: another tab tells so itself (holdTab), a list as it answers (listBuilt; Next and Previous do
// nothing while it asks, list.js 462, 472).
function placeClicked(e) {
    var button = !placePressing && e.target.closest('.emby-tab-button, .alphaPickerButton, .btnNextPage, .btnPreviousPage');
    if (!button) {
        return;
    }
    endPlace();
    var list = placeLists.get(button.closest('.page'));
    if (list) {
        list.picked = list.picked || !list.asking || button.classList.contains('alphaPickerButton');
    } else if (!button.classList.contains('emby-tab-button')) {
        placePicked = true;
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

// The restore due at the address now.
function dueHere() {
    return placeDue && placeDue.place.url === window.location.href ? placeDue : null;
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
        pickLeftTab(due); // its opening stopped, and nothing opened yet
    }
}

function placeHidden() {
    if (document.hidden) {
        endPlace();
    }
}

// Whether a page shows for the address now: one of two quick Backs still shows, late (viewContainer.js 98), when the
// address is already the next one's. Told by what it was opened with, its address's query (viewManager.js 101-123; the
// whole path where there is none); a React page has none, and is never late.
function shownHere(e) {
    var opened = e.detail && e.detail.params, here = window.location.hash.slice(1);
    return !opened || new URLSearchParams(opened).toString() === new URLSearchParams(here.slice(here.indexOf('?') + 1)).toString();
}

// Each of Jellyfin's pages as it shows. With a restore due, the first at its address: watched for changes from here on.
function placePageShown(e) {
    var page = e.target, restored = !!(e.detail && e.detail.isRestored);
    if (!page.classList || !page.classList.contains('page')) {
        return;
    }
    placeShown = shownHere(e) ? window.location.href : '#'; // late: no address's, so nothing of it is kept
    var due = dueHere();
    if (!due || due.page || placeShown === '#') {
        return;
    }
    due.page = page;
    pickLeftTab(due, restored);
    if (restored) {
        listKept(due);
    }
    due.changes.observe(page, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    due.changes.observe(document.body, { childList: true }); // Jellyfin's spinner, added as it first shows
    hearParts(due);
    due.frame = window.requestAnimationFrame(function () {
        due.frame = 0;
        attempt('a page\'s first frame', placeDrawn, [due, restored]);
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
    if ((spinner && spinner.classList.contains('mdlSpinnerActive')) || !due.page.getClientRects().length) {
        return false;
    }
    var view = pageView(due.page);
    return Object.keys(view).every(function (key) {
        return view[key] === place[key] || (key === 'tab' && place.tab === null);
    });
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
        if (judged && !due.turned) {
            evidence('back-place', 'clean', placeAt('back at its place by itself'));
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
    var went = placeAt(Math.round(from) + ' to ' + Math.round(to) + ' px');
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
        if (!again && !due.turned) { // told once a restore
            applied('back-place', went);
        }
    }
}

FIXES['back-place'] = function () {
    if (!window.navigation || !window.navigation.addEventListener) {
        return;
    }
    places = new Map();
    placeLists = new WeakMap();
    window.addEventListener('scroll', placeScrolled, { passive: true });
    document.addEventListener('pageshow', placePageShown, true);
    document.addEventListener('pagebeforeshow', listBuilt, true);
    document.addEventListener('viewbeforeshow', function (e) { // sent each time a page shows, before its tabs are told
        placeLate = !shownHere(e);
    }, true);
    document.addEventListener('beforetabchange', holdTab, true);
    document.addEventListener('tabchange', holdTab, true);
    document.addEventListener('click', placeClicked, true);
    window.navigation.addEventListener('navigate', placeNavigate);
};
