// ================================================================== fix: genres-refresh: jellyfin-web #8993
//
// Every web client on 12.x, a library's Genres tab: each time something starts or stops playing or is marked, on any
// of your devices, the page freezes and uses hundreds of megabytes more. Each genre's row marks its query stale at
// every UserDataChanged message (ItemsContainer.tsx v12.4 178-180, 277), but the Genres rows are given no key
// (GenresSectionContainer.tsx 64-84), and invalidateQueries({ queryKey: undefined }) marks every query of the page.
// So with 100 rows, each message cancels and starts again the fetches of all 100 rows 100 times over. Seen live on
// 12.4 with no plugin: 100 genres, one album made a favourite, 19 s of a computer's page frozen.
// Here the first such call runs, and the same call again within its task does nothing: everything is marked stale and
// being fetched already. The rows are fetched once a message, as Jellyfin means them to be.
// What it leaves: the rows then come back in a new order (they are Random), as Jellyfin has it.
// Checking: the same call twice in a task is the bug (and dropped, as the fix always does), also with a key that the
// rows share (a Jellyfin that half fixes it); a UserDataChanged message with two Genres rows or more showing and no
// such pair around it, a clean pass. Watching (off): Jellyfin's calls run
// until the bug is seen.
var genresCalled = {}; // the calls for every row that have run in this task, by their key
var genresRepeatedAt = 0; // when one last came again in its task

// Whether a key marks every Genres row, not one: none, or the start of theirs (['Items'], or more without a genre).
function genresKey(key) {
    return key === undefined || (Array.isArray(key) && key[0] === 'Items' && !(key[1] && key[1].genreIds));
}

// A call through the client's invalidateQueries, before it runs: NO_REFRESH for one for every row that has run in this
// task already. One with more in it than the key isn't a row's (the Played and Favourite buttons').
function genresInvalidating(filters) {
    if (!filters || !genresKey(filters.queryKey) || Object.keys(filters).join() !== 'queryKey') {
        return null;
    }
    var called = JSON.stringify([filters.queryKey]);
    if (!genresCalled[called]) {
        genresCalled[called] = true;
        Promise.resolve().then(function () { genresCalled = {}; });
        return null;
    }
    var now = Date.now();
    if (now - genresRepeatedAt > 1000 && bug('genres-refresh', 'the rows of a Genres tab each marked every row stale')) {
        applied('genres-refresh', 'fetched a Genres tab once, not once more for each of its rows');
    }
    genresRepeatedAt = now;
    return repairing('genres-refresh') ? NO_REFRESH : null;
}

// Whether a query is a Genres row's: ['Items', { genreIds: [its genre], ... }] (useFetchItems.ts v12.4 59-64).
function genreRow(q) {
    var asked = q.queryKey[0] === 'Items' ? q.queryKey[1] : null;
    return !!asked && Array.isArray(asked.genreIds);
}

// Whether two Genres rows or more show, with their answers.
function genresShown(client) {
    return client.getQueryCache().findAll({ queryKey: ['Items'] }).filter(function (q) {
        return genreRow(q) && q.state.data !== undefined && watched(q);
    }).length > 1;
}

FIXES['genres-refresh'] = function () {
    withQueryClient(function (client) {
        onInvalidate(client, genresInvalidating, true);
        onCacheEvent(client, function (event) {
            if (event.type === 'observerAdded' && genreRow(event.query)) {
                hearUserData(window.ApiClient); // a row shows: checking goes by the messages of its server
            }
        });
        onUserDataChanged(function () {
            var from = Date.now() - 1000; // the rows may hear the message first
            if (checking('genres-refresh') && genresShown(client)) {
                setTimeout(function () {
                    if (genresRepeatedAt < from && genresShown(client)) {
                        evidence('genres-refresh', 'clean', 'a Genres tab\'s rows left the rest of the page alone after a watch-status change');
                    }
                }, USER_DATA_JUDGE_AFTER);
            }
        });
    });
};
