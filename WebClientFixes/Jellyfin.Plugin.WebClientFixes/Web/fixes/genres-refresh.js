// ================================================================== fix: genres-refresh: jellyfin-web #8993
//
// Every web client on 12.x, a library's Genres tab: each time something starts or stops playing or is marked, on any
// of your devices, the page freezes and uses hundreds of megabytes more, and every row comes back in a new order.
// Each genre's row marks its query stale at every UserDataChanged message (ItemsContainer.tsx v12.4 178-180, 277),
// but the Genres rows are given no key (GenresSectionContainer.tsx 64-84): invalidateQueries({ queryKey: undefined })
// marks every query of the page. So with 100 rows, each message cancels and starts again the fetches of 100 rows 100
// times over. Seen live on 12.4 with no plugin: 100 genres, one album made a favourite, 19 s of a computer's page
// frozen.
// Here such a call does nothing while Genres rows are cached, and the message's user data goes into the items it names
// in the rows (putUserData), so their played and favourite marks still change. A row's order is random, and Jellyfin
// itself keeps it on coming back to the page (useGetItems, useFetchItems.ts 67-69). TkDodo's "Using WebSockets with
// React Query" does the same where a big page hears small and frequent changes.
// Left to Jellyfin: the Played and Favourite buttons on a row's cards, whose call has more in it than the key: it marks
// every query once, and the rows come back in a new order. The other pages' rows have a key.
// Checking: such a call while Genres rows show is the bug (and kept back, as the fix always does); a UserDataChanged
// message after which none comes for 1.5 s, a clean pass. Watching (off): Jellyfin's calls run until the bug is seen.
var genreCalls = 0, genreCallsNow = 0; // such calls: all of them; those of this task

// A Genres row's query: ['Items', { genreIds: [its genre], sortBy: ['Random'], ... }].
function genreRow(q) {
    var by = q.queryKey[0] === 'Items' && q.queryKey[1];
    return !!by && Array.isArray(by.genreIds) && by.genreIds.length === 1 && Array.isArray(by.sortBy) && by.sortBy[0] === 'Random';
}

function genreRows(client) {
    return client.getQueryCache().findAll({ queryKey: ['Items'] }).filter(genreRow);
}

// A call through the client's invalidateQueries, before it runs: NO_REFRESH for a Genres row's. Each message brings one
// from every row, in one task: judged and counted at the first.
function genresInvalidating(client, filters) {
    if (!filters || filters.queryKey !== undefined || Object.keys(filters).join() !== 'queryKey') {
        return null;
    }
    if (!genreCallsNow) {
        hearUserData(window.ApiClient); // the rows take their marks from the messages of the server shown
        if (!genreRows(client).some(watched)) {
            return null;
        }
        Promise.resolve().then(function () { genreCallsNow = 0; });
        if (bug('genres-refresh', 'each row of a Genres tab marked everything on the page stale')) {
            applied('genres-refresh', 'kept a Genres tab from fetching all its rows again for each of them');
        }
    }
    genreCallsNow++;
    genreCalls++;
    return repairing('genres-refresh') ? NO_REFRESH : null;
}

// A UserDataChanged message (onUserDataChanged): its user data put into the rows; checking, with rows showing, whether
// they call.
function genresUserData(client, byId) {
    if (!repairing('genres-refresh')) {
        return;
    }
    var rows = genreRows(client), calls = genreCalls - genreCallsNow;
    rows.forEach(function (q) {
        putUserData(q, byId);
    });
    if (checking('genres-refresh') && rows.some(watched)) {
        setTimeout(function () {
            if (genreCalls === calls && genreRows(client).some(watched)) {
                evidence('genres-refresh', 'clean', 'a Genres tab\'s rows left the rest of the page alone after a watch-status change');
            }
        }, USER_DATA_JUDGE_AFTER);
    }
}

FIXES['genres-refresh'] = function () {
    withQueryClient(function (client) {
        onInvalidate(client, function (filters) {
            return genresInvalidating(client, filters);
        });
        onUserDataChanged(function (userId, list, byId) {
            genresUserData(client, byId);
        });
    });
};
