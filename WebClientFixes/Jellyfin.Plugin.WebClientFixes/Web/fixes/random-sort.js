// ================================================================== fix: random-sort: jellyfin-web #8892
//
// A library sorted by Random reshuffles while you look at it: at every track change, after marking an item played or
// a favourite, and on coming back to it a minute or more later (Back from an item). The library page loads its items
// through the query cache (useGetItemsViewByType, as in libraryView's notes) with no options of its own for Random
// (useGetItems has some: kept, not fetched again on mount), so the view is fetched again whenever Jellyfin marks
// ['User', id, 'Items'] stale (QueryClientEventHandler and ItemsContainer at every UserDataChanged message, which the
// server sends as each item starts and stops playing and at every played or favourite change; the cards' Played and
// Favourite buttons) and whenever it is shown again over a minute after it came (staleTime), and the server answers in
// a new order (ORDER BY RANDOM(), no seed). Here, a Random view's answer fetched on this page is kept: its staleTime is
// TanStack Query's 'static' (never stale: Jellyfin's invalidations still mark it, but neither they nor coming back to
// it fetch it again), set as jellyfin-web's options for it are made (QueryClient.defaultQueryOptions, wrapped), where
// Jellyfin sets no staleTime of its own. The items it shows are kept up to date in place: each UserDataChanged
// message's user data (played, position, favourite) goes into the items it names (Query.setData, as setQueryData
// does), so played marks and the cards' buttons still change (not a series' unplayed count: the message names the
// season). Fetched anew as Jellyfin fetches it: after a reload (an answer saved before the page loaded isn't kept),
// when Jellyfin asks for a refresh after you change items (REFRESH_NEEDED: deleting, editing, adding to a collection
// or playlist; answers from before it aren't kept), on Jellyfin's own refetch (the library changed), and when you
// change the sort away from Random (the view's Random answers nothing shows are dropped, so choosing Random again
// shuffles anew, as on a first visit). Another page, filter or view mode keeps its own answer, as in Jellyfin.
// Checking: Jellyfin marking a shown Random view stale (its invalidateQueries reaching it, outside a refresh), or the
// page coming back to one marked stale or older than a minute, while Jellyfin's own options don't keep it (no
// staleTime 'static' of its own) is the bug: that fetches it again. A UserDataChanged message after which Jellyfin
// leaves a shown Random view alone for 1.5 s, or either with a staleTime 'static' of Jellyfin's own, is a clean pass.
// Watching (off): Jellyfin's code runs as it is until that bug is seen.
var randomKeptFrom = PAGE_LOADED; // answers fetched since are kept: on this page, since the last refresh asked for
var randomStaleTime = JELLYFIN_STALE_TIME; // the client's default staleTime, read as the query cache is found
var randomSeen = false; // a Random view's options were made: before, no query is one this fix keeps or judges
var randomRefreshing = false; // Jellyfin is handling a REFRESH_NEEDED
var randomMarks = 0, randomMarksNow = 0; // Jellyfin's marks of a shown Random view: all of them; those of this task

// Whether a library view is sorted by Random (its SortBy, as useGetItems tests it).
function randomView(view) {
    var by = view && view.settings.SortBy;
    return !!view && Array.isArray(by) && by.indexOf('Random') >= 0;
}

// A Random view's answer this fix keeps: fetched on this page since the last refresh asked for.
function keptRandom(q) {
    var st = q && q.state;
    return !!st && st.data !== undefined && st.dataUpdatedAt >= randomKeptFrom && randomView(libraryView(q.queryKey));
}

// A Random view's staleTime, where Jellyfin sets none of its own: 'static' while its answer is kept, else the client's.
function keepRandom(q) {
    return keptRandom(q) ? 'static' : randomStaleTime;
}

// A Random view a page shows, with an answer.
function shownRandom(q) {
    return randomView(libraryView(q.queryKey)) && q.state.data !== undefined && watched(q);
}

// Jellyfin's own staleTime for query q, as options (the query's, or an observer's) have it: under keepRandom, the
// client's (Jellyfin set none of its own).
function jellyfinStaleTime(options, q) {
    return options && options.staleTime === keepRandom ? randomStaleTime : staleTimeIn(options, q);
}

// Jellyfin's options for a query, as they are made (QueryClient.defaultQueryOptions): a Random view's staleTime,
// where Jellyfin left it the client's, made keepRandom (repairing).
function randomOptions(client, args, options) {
    if (!randomView(libraryView(options && options.queryKey))) {
        return;
    }
    randomSeen = true;
    hearUserData(window.ApiClient); // a kept answer takes its played marks from the messages of the server shown
    if (repairing('random-sort') && options.staleTime === randomStaleTime && typeof randomStaleTime !== 'function') {
        options.staleTime = keepRandom;
    }
}

// Queries being marked stale (onInvalidate): the shown Random views among them are judged once they are, outside a
// refresh and a call that fetches nothing again. None looked for before a Random view was seen.
function randomInvalidating(client, filters) {
    if (!randomSeen || randomRefreshing || (filters && filters.refetchType === 'none')) {
        return null;
    }
    var shown = client.getQueryCache().findAll(filters).filter(shownRandom);
    return function () {
        var now = Date.now();
        shown.forEach(function (q) {
            randomMarked(q, now);
        });
    };
}

// Jellyfin marked a shown Random view stale (its invalidateQueries): judged, and where this fix keeps it, counted as
// stepping in (once a second: two handlers mark it at each message). Counted for randomUserData's judgement, with
// the marks of this task (a handler of Jellyfin's for the same message, ahead of this fix's, marks it before the fix
// hears the message).
function randomMarked(q, now) {
    if (jellyfinStaleTime(q.options, q) === 'static') {
        evidence('random-sort', 'clean', 'Jellyfin keeps a library sorted by Random as it marks it stale');
        return;
    }
    randomMarks++;
    if (!randomMarksNow) {
        Promise.resolve().then(function () { randomMarksNow = 0; });
    }
    randomMarksNow++;
    if (bug('random-sort', 'Jellyfin marked a library sorted by Random stale, which fetches it again in a new order') &&
        q.options.staleTime === keepRandom && keptRandom(q) && !(now - (q.__wcfKeptAt || 0) < 1000)) {
        q.__wcfKeptAt = now;
        applied('random-sort', libraryView(q.queryKey).type + ': kept the random order Jellyfin would have fetched again');
    }
}

// Puts a UserDataChanged message's user data (as the server now has it: played, position, favourite; byId, by item
// id) into the items of the kept Random answers that it names.
function keepUserData(views, byId) {
    if (!Object.keys(byId).length) {
        return;
    }
    views.forEach(function (q) {
        var answer = q.state.data, items = answer && answer.Items, updated = null;
        if (!keptRandom(q) || !Array.isArray(items) || typeof q.setData !== 'function') {
            return;
        }
        items.forEach(function (item, i) {
            var u = item && item.UserData ? byId[idOf(item.Id)] : null;
            if (u) {
                updated = updated || items.slice();
                updated[i] = copyOf(item, { UserData: copyOf(item.UserData, u) });
            }
        });
        if (updated) {
            q.setData(copyOf(answer, { Items: updated }), { manual: true });
        }
    });
}

// A UserDataChanged message (onUserDataChanged): its user data put into the kept answers; checking, a shown Random
// view that Jellyfin leaves alone for USER_DATA_JUDGE_AFTER is a clean pass. Nothing to do while watching, or
// before a Random view was seen.
function randomUserData(client, userId, byId) {
    if (!randomSeen || !repairing('random-sort')) {
        return;
    }
    var views = userQueries(client, userId, function (key) {
        return randomView(libraryView(key));
    });
    keepUserData(views, byId);
    var shown = checking('random-sort') ? views.filter(shownRandom) : [], marks = randomMarks - randomMarksNow;
    if (shown.length) {
        setTimeout(function () {
            if (randomMarks === marks && shown.some(shownRandom)) {
                evidence('random-sort', 'clean', 'Jellyfin left a library sorted by Random as it was after a watch-status change');
            }
        }, USER_DATA_JUDGE_AFTER);
    }
}

// LibraryProvider's observer moved (onLibraryViewMove). From a Random answer to another sort of the same view, you
// changed the sort: the view's Random answers nothing shows are dropped (repairing), so choosing Random again
// shuffles anew. To a Random answer that Jellyfin's options fetch again on mount (marked stale, or older than their
// staleTime): the bug, which keepRandom repairs (counted as stepping in); kept by a staleTime 'static' of
// Jellyfin's own: a clean pass.
function randomMoved(client, query, view, beforeView, observer) {
    var options = observer.options || {};
    if (beforeView && beforeView.view === view.view && randomView(beforeView) && !randomView(view)) {
        if (repairing('random-sort')) {
            var cache = client.getQueryCache();
            cache.findAll({ queryKey: query.queryKey.slice(0, 6) }).forEach(function (q) {
                if (randomView(libraryView(q.queryKey)) && q.getObserversCount() === 0) {
                    cache.remove(q);
                }
            });
        }
        return;
    }
    if (!keptRandom(query) || options.enabled === false || options.refetchOnMount === false) {
        return;
    }
    var t = jellyfinStaleTime(options, query);
    if (t === 'static') {
        evidence('random-sort', 'clean', view.type + ': Jellyfin keeps a library sorted by Random on coming back to it');
    } else if ((query.state.isInvalidated || !(Date.now() - query.state.dataUpdatedAt < t)) &&
        bug('random-sort', view.type + ': coming back to a library sorted by Random fetches it again in a new order') &&
        options.staleTime === keepRandom) {
        applied('random-sort', view.type + ': kept the random order on coming back to it');
    }
}

// Jellyfin asked to refresh the items shown (REFRESH_NEEDED, after items were deleted, edited, or added to a
// collection or playlist): the answers kept so far are Jellyfin's again, so its own handler fetches the shown ones
// anew, and isn't judged.
function onRefreshNeeded(obj, args, dispatch) {
    if (obj !== document) {
        return dispatch();
    }
    randomKeptFrom = Date.now() + 1;
    randomRefreshing = true;
    try {
        return dispatch();
    } finally {
        randomRefreshing = false;
    }
}

function hookRandomSort(client) {
    randomStaleTime = defaultStaleTime(client);
    if (!afterMethod(client, 'defaultQueryOptions', null, randomOptions)) {
        return; // a query cache of another shape: Jellyfin's as it is
    }
    onInvalidate(client, function (filters) {
        return randomInvalidating(client, filters);
    });
    onLibraryViewMove(client, function (query, view, beforeView, observer) {
        randomMoved(client, query, view, beforeView, observer);
    });
    onUserDataChanged(function (userId, list, byId) {
        randomUserData(client, userId, byId);
    });
}

FIXES['random-sort'] = function () {
    withQueryClient(hookRandomSort);
    onTrigger('REFRESH_NEEDED', onRefreshNeeded);
};
