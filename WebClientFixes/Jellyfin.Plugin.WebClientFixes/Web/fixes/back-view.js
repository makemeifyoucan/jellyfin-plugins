// ================================================================== fix: back-place: a list's page and letter, a tab
//
// back-place's second part: Jellyfin forgets more than how far down a page was when it builds it again. Here a restore
// due (placeDue) puts back a list's page of results and its letter, or the tab, before back-place.js scrolls.
var placeStarts = null; // where the results on each /list page start, by page (a WeakMap)

// ---- a list's page of results and letter
//
// /list: a genre, studio, tag or folder, what Favorites' and Live TV's headings open. Built again it asks for its first
// page of results with no letter: where it was left is in its own variables (list.js 439-442), which only its buttons
// change. All it asks for goes through its fetchData, and each answer says where it starts. With a restore due, the
// letter it was left with is pressed before its first request, and Next, whose button that answer brings, before the
// answer is drawn: then it is asked once more. The list is kept from asking at each press. So it is drawn once, where
// it was left.

// Each /list page as Jellyfin has built it, before it asks for anything.
function listBuilt(e) {
    var page = e.target;
    if (hashRoute(window.location.href) !== '/list' || placeStarts.has(page)) {
        return;
    }
    var list = page.getElementsByClassName('itemsContainer')[0], due = dueHere(), asked = false;
    placeStarts.set(page, 0);
    chainMethod(list, 'fetchData', function (ask) {
        return function () {
            var again = asked;
            asked = true;
            return (again || !due || !repairing('back-place') ? ask.call(list) : askWhereLeft(due, page, list, ask)).then(function (answer) {
                placeStarts.set(page, answer && answer.StartIndex || 0);
                if (again) {
                    keepPlace(); // another page of results or letter: the page may not have moved
                }
                return answer;
            });
        };
    });
}

// A list's first answer with a restore due: where it was left.
function askWhereLeft(due, page, list, ask) {
    return Promise.resolve().then(function () { // the letters are made right after the list is asked (list.js 877-888)
        attempt('a list\'s letter', pressLetter, [due, page, list]);
        return ask.call(list);
    }).then(function (answer) {
        return attempt('a list\'s page of results', pressNext, [due, page, list, answer]) ? ask.call(list) : answer;
    });
}

function pressLetter(due, page, list) {
    return due.place.letter && pressList(due, list, page.querySelector('.alphaPickerButton[data-value="' + due.place.letter + '"]'), 1);
}

// Next, as many times as it takes to where the list was left, or to the last page there is when that one is gone. Not
// without its letter: those are other pages.
function pressNext(due, page, list, answer) {
    var from = answer.StartIndex, to = Math.min(due.place.start, answer.TotalRecordCount - 1);
    return pickedLetter(page) === due.place.letter &&
        pressList(due, list, page.querySelector('.btnNextPage'), Math.floor((to - from) / answer.Items.length));
}

// Whether the button was pressed: the restore may be over, and the button or the times to press it none.
function pressList(due, list, button, times) {
    if (due !== placeDue || !button || !(times > 0)) {
        return false;
    }
    whileSwapped(list, 'refreshItems', function () {
        return function () {
            return new Promise(noop); // never done: Jellyfin would go to the top then, and focus the first card
        };
    }, function () {
        while (times-- > 0) {
            button.click();
        }
    });
    due.turned = 'the page of results or letter it was left on';
    return true;
}

// ---- the older pages' tabs
//
// Home and the older libraries open on their first tab when they are built again, or on the one in their address.
// Jellyfin tells its own opening in two events at the tabs, which start that tab loading (emby-tabs.js): with a restore
// due for another tab both are stopped on their way, and that one is picked instead, as a click would. An older page is
// told as it shows (Live TV twice), so its tab is picked at its pageshow; Home after it, in the same step of the script.
function holdTab(e) {
    var due = dueHere(), tabs = e.target, left = due && due.place.tab;
    if (!Number(left) || due.turned || String(e.detail.selectedTabIndex) === left || !repairing('back-place') ||
        !tabs.classList.contains('tabs-viewmenubar') || !tabs.querySelector('.emby-tab-button[data-index="' + left + '"]')) {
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
    if (due.tabs && !due.turned) {
        due.turned = 'the tab it was left on';
        attempt('the tab a page was left on', function () {
            due.tabs.selectedIndex(Number(due.place.tab));
        });
    }
}
