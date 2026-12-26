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
// Checking: the same call twice in a task is the bug (and dropped, as the fix always does); a UserDataChanged message
// with two Genres rows or more showing and no such call around it, a clean pass. Watching (off): Jellyfin's calls run
// until the bug is seen.
var genresCalled = false; // a call without a key has run in this task
var genresRepeatedAt = 0; // when one last came again in its task

// A call through the client's invalidateQueries, before it runs: NO_REFRESH for one without a key that repeats the
// one before it in this task. One with more in it than the key isn't a row's (the Played and Favourite buttons').
function genresInvalidating(filters) {
    if (!filters || filters.queryKey !== undefined || Object.keys(filters).join() !== 'queryKey') {
        return null;
    }
    if (!genresCalled) {
        genresCalled = true;
        Promise.resolve().then(function () { genresCalled = false; });
        return null;
    }
    var now = Date.now();
    if (now - genresRepeatedAt > 1000 && bug('genres-refresh', 'the rows of a Genres tab each marked everything on the page stale')) {
        applied('genres-refresh', 'fetched a Genres tab once, not once more for each of its rows');
    }
    genresRepeatedAt = now;
    return repairing('genres-refresh') ? NO_REFRESH : null;
}

// Whether two Genres rows or more show: their queries (['Items', { genreIds: [its genre], ... }]) answered and watched.
function genresShown(client) {
    return client.getQueryCache().findAll({ queryKey: ['Items'] }).filter(function (q) {
        var asked = q.queryKey[1];
        return !!asked && Array.isArray(asked.genreIds) && q.state.data !== undefined && watched(q);
    }).length > 1;
}

FIXES['genres-refresh'] = function () {
    withQueryClient(function (client) {
        onInvalidate(client, genresInvalidating, true);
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
