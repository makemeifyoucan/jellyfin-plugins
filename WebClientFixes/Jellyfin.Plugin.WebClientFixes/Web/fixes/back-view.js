// ================================================================== fix: back-place: a list's page and letter, a tab
//
// back-place's second part: Jellyfin forgets more than how far down a page was when it builds it again. Here a restore
// due (placeDue) puts back a list's page of results and its letter, or the tab, before back-place.js scrolls.
var placePressing = false; // a list's button pressed here, not by someone
// Each /list page's list, by page (a WeakMap): { start, letter: where the page of results it shows starts, and the letter
// it was asked with; step: what Next moves by; asked: how many times it asked; asking: Jellyfin's isLoading (list.js
// 461, 506, 517); restoring: what it asked for to be put back, while it is on its way; picked: a letter, Next or
// Previous was pressed by someone, and not answered yet }.
var placeLists = null;

// ---- a list's page of results and letter
//
// /list: a genre, studio, tag or folder, what Favorites' and Live TV's headings open. Built again it asks for its first
// page of results with no letter: where it was left is in its own variables (jellyfin-web v12.4 list.js 449-452), which
// only its buttons change. All it asks for goes through its fetchData, and each answer says where it starts. With a
// restore due, each time it asks, what it shows is put right by what that says: another letter than the one it was left
// with is pressed before its request, and Next or Previous, whose buttons that answer brings, before the answer is
// drawn: then it is asked once more. The list is kept from asking at each press. So it is drawn once, where it was left.
// Asking again meanwhile (a video just ended, emby-itemscontainer.js 240-248) it waits for that, then asks for itself:
// where it was left, and as it is by then. Also once a tap has ended the restore; not for a letter picked.
// A list is kept by its address alone (viewContainer.js 189-190): opened twice, both entries get the same page, maybe
// on the other's page of results. Shown again so, it asks again.
var LIST_TURNED = 'the page of results or letter it was left on';

// Each /list page as Jellyfin has built it, before it asks for anything.
function listBuilt(e) {
    var page = e.target;
    if (hashRoute(window.location.href) !== '/list' || placeLists.has(page) || !shownHere(e)) {
        return;
    }
    // step: list.js reads it as the page is built (userSettings.js 522-528; 0, no pages, has no Next).
    var list = page.getElementsByClassName('itemsContainer')[0];
    var at = {
        start: 0, letter: null, step: parseInt(userSetting('-libraryPageSize'), 10) || 100, asked: 0, asking: false, restoring: null,
        picked: false
    };
    placeLists.set(page, at);
    chainMethod(list, 'fetchData', function (ask) {
        return function fetchData() {
            if (at.restoring && !at.picked) {
                return at.restoring.then(fetchData, fetchData);
            }
            var due = dueHere(), turn = ++at.asked;
            function latest() {
                return turn === at.asked; // not asked for something else since
            }
            due = due && due.page === page ? due : null; // this page's. A list being left may ask, the address another's
            at.asking = true;
            var answers = (due ? askWhereLeft(due, page, list, at, ask, latest) : ask.call(list)).then(function (answer) {
                if (latest()) {
                    at.start = answer && answer.StartIndex || 0;
                    at.letter = pickedLetter(page);
                    if (at.picked && shownPage() === page) {
                        keepPlace(); // the page may not have moved
                    }
                    at.picked = false;
                }
                return answer;
            }).finally(function () {
                at.asking = false;
                if (at.restoring === answers) {
                    at.restoring = null;
                }
            });
            if (due) {
                at.restoring = answers;
            }
            return answers;
        };
    });
}

// A list Jellyfin kept, shown again: paused until it has shown (list.js 877, 942), it asks as it goes on.
function listKept(due) {
    var page = due.page, at = placeLists.get(page);
    if (at && (at.start !== due.place.start || at.letter !== due.place.letter)) {
        page.getElementsByClassName('itemsContainer')[0].refreshItems();
    }
}

// A list's answer with a restore due: where it was left. Refused, or no connection: what it still shows stays, with the
// letter and the page of results its buttons go on from, unless someone had it ask for something else since (latest).
function askWhereLeft(due, page, list, at, ask, latest) {
    var shown = null, lettered = false;
    return Promise.resolve().then(function () { // the letters are made right after the list is asked (list.js 877-888)
        shown = pickedLetter(page);
        lettered = attempt('a list\'s letter', turnLetter, [due, page, list]);
        return ask.call(list);
    }).then(function (answer) {
        if (lettered) {
            turned(due, LIST_TURNED);
        }
        var by = attempt('a list\'s page of results', turnPages, [due, page, list, at.step, answer]);
        return !by ? answer : ask.call(list).then(function (there) {
            turned(due, LIST_TURNED);
            return there;
        }, function () {
            if (latest()) {
                pressPages(page, list, -by);
            }
            return answer;
        });
    }, function (e) {
        if (lettered && latest()) {
            pressLetter(page, list, shown); // goes to the letter's first page
            pressPages(page, list, Math.floor(at.start / at.step));
        }
        throw e;
    });
}

// Whether another letter was picked than the one the list was left with, and that one is now.
function turnLetter(due, page, list) {
    var left = due.place.letter;
    return pickedLetter(page) !== left && due === placeDue && notOn(LIST_TURNED) && pressLetter(page, list, left);
}

// Picks a letter, or none (null): pressing the one picked clears it (alphaPicker.js 155-156). Whether it is picked now.
function pressLetter(page, list, letter) {
    pressList(list, page.querySelector('.alphaPickerButton[data-value="' + (letter || pickedLetter(page)) + '"]'), 1);
    return pickedLetter(page) === letter;
}

// Goes to the page of results the list was left on, or the last there is when that one is gone: how many pages on (or
// back, below 0). None without its letter: those are other pages.
function turnPages(due, page, list, step, answer) {
    var to = Math.max(0, Math.min(due.place.start, answer.TotalRecordCount - 1));
    var by = due === placeDue && pickedLetter(page) === due.place.letter ? Math.floor((to - answer.StartIndex) / step) : 0;
    if (!by || !pageButton(page, by) || !notOn(LIST_TURNED)) {
        return 0;
    }
    pressPages(page, list, by);
    return by;
}

function pageButton(page, by) {
    return page.querySelector(by > 0 ? '.btnNextPage' : '.btnPreviousPage');
}

function pressPages(page, list, by) {
    pressList(list, pageButton(page, by), Math.abs(by));
}

// Presses it, if there is one. When off too: back from a page that couldn't be had, it still is.
function pressList(list, button, times) {
    if (!button) {
        return;
    }
    var off = button.disabled;
    button.disabled = false;
    placePressing = true;
    whileSwapped(list, 'refreshItems', function () {
        return function () {
            return new Promise(noop); // never done: Jellyfin would go to the top then, and focus the first card
        };
    }, function () {
        while (times-- > 0) {
            button.click();
        }
    });
    placePressing = false;
    button.disabled = off;
}

// Jellyfin didn't put this back: the bug. Whether to do it here.
function notOn(what) {
    return bug('back-place', placeAt('not on ' + what));
}

// Something other than the scroll put back: told once a restore, as it is done.
function turned(due, what) {
    if (!due.turned) {
        due.turned = true;
        applied('back-place', placeAt(what));
    }
}

// ---- the older pages' tabs
//
// Home and the older libraries open on their first tab when they are built again, or on the one in their address or
// settings. Jellyfin tells its own opening in two events at the tabs, which start that tab loading (emby-tabs.js): with a
// restore due for another tab both are stopped on their way, and that one is picked instead, as a click would. An older
// page is told as it shows (Live TV twice), so its tab is picked at its pageshow; Home after it. Each in the same step of
// the script (viewContainer.js 101-118 and viewManager.js 147 wait for nothing in between), so no tap comes before the
// pick. Opening another than the first, the second event comes 120 ms after the first (emby-tabs.js 86-97, 261-265):
// stopped too, the restore over by then or not. What someone picks says which tab was open; an opening doesn't.
var TAB_TURNED = 'the tab it was left on';
var placeHeld = null; // an opening stopped, or two of the same tab: { tabs, tab, more: how many second events are to come }
var placeLate = false; // the page being shown is not the address's (shownHere), nor are the tabs told before the next

// The first tab too: an address can open another one (?tab=, a landing tab).
function holdTab(e) {
    var due = dueHere(), tabs = e.target, left = due && due.place.tab, to = e.detail.selectedTabIndex, from = e.detail.previousIndex;
    var opening = typeof from !== 'number' || from === to, first = e.type === 'beforetabchange';
    if (opening && placeHeld && placeHeld.tabs === tabs && placeHeld.tab === to) {
        e.stopImmediatePropagation();
        placeHeld.more += first ? 1 : -1;
        if (!placeHeld.more) {
            placeHeld = null; // Jellyfin may tell that tab again later (triggerTabChange, as a video ends)
        }
        return;
    }
    if (!first) {
        return; // of an opening or a pick that went through
    }
    if (!due && !opening) {
        placePicked = true; // by a click or a swipe (maintabsmanager.js 55-65)
    }
    if (!opening || left === null || due.turned || placeLate || String(to) === left || !tabs.classList.contains('tabs-viewmenubar') ||
        !tabs.querySelector('.emby-tab-button[data-index="' + left + '"]') || !notOn(TAB_TURNED)) {
        return;
    }
    e.stopImmediatePropagation();
    placeHeld = { tabs: tabs, tab: to, more: 1 };
    due.tabs = tabs;
    if (due.page) {
        Promise.resolve().then(function () {
            pickLeftTab(due);
        });
    }
}

// The tab a page was left on, where its opening was stopped, or where Jellyfin kept it on another one and opens none
// (tabbedview.js 78, 92-98).
function pickLeftTab(due, kept) {
    var left = due.place.tab, tabs = due.tabs;
    if (kept && !tabs && left !== null && openTab(due.page) !== left && notOn(TAB_TURNED)) {
        tabs = document.querySelector('.tabs-viewmenubar');
    }
    if (tabs && !due.turned) {
        turned(due, TAB_TURNED);
        attempt('the tab a page was left on', function () {
            tabs.selectedIndex(Number(left));
        });
    }
}
