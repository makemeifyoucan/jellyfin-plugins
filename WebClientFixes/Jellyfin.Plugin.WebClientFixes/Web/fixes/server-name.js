// ================================================================== fix: server-name: jellyfin-web #8753
//
// Every web client on 12.x: after signing out and back in (as the same user or another), the top bar and the menu
// show "Jellyfin" instead of the server's name, and the dashboard's server name and version are blank, for a minute
// or longer, even after a reload. Signing out (Dashboard.logout) revokes the token, then clears the query cache; a
// component that renders meanwhile fetches ['SystemInfo'] again with the revoked token, and the server answers 401.
// The query cache's onError (utils/query/queryClient.ts) answers a 401 with setQueryData(key, null): that turns the
// refused query, which TanStack Query had marked stale as it does any failed one, into an answer of null counted
// fresh for jellyfin-web's minute and saved to IndexedDB. So the next sign-in (or a reload within the minute) has
// nothing to fetch, and ServerButton.tsx and DrawerHeaderLink.tsx show `systemInfo?.ServerName || 'Jellyfin'`. Any
// query refused with 401 gets the same fresh null (UserViews and SyncPlay's group list were refused too while
// signing out, before the cache was cleared), and a refusal is never an answer to keep, so every key is looked
// after. Here, once jellyfin-web's handler has run, a refused query it left as a fresh answer is marked stale
// (Query.invalidate: marked only, nothing is fetched now, so a revoked token isn't tried again): the null stays, as
// Jellyfin means, but the next sign-in, page or reload fetches it anew. Heard on the query cache's own events (an
// error with HTTP 401), looked at a microtask later, after the cache's onError; nothing of jellyfin-web's is wrapped.
// Checking: a refused query left as a fresh answer is the bug (and marked stale, as the fix always does); one left
// stale (still failed, marked stale, fetching again) is a clean pass, and so is one jellyfin-web's handler removed
// (in the cache when refused, gone once the handler has run: nothing else runs in between, and signing out's clear()
// cancels queries silently, with no refusal heard). One not in the cache when refused tells nothing. Watching (off):
// the fresh answer is left until that bug is seen.
function unauthorized(error) {
    return (error && ((error.response && error.response.status) || error.status || error.statusCode)) === 401;
}

// Whether the refused query was given an answer counted fresh: a success written since the refusal (setQueryData
// stamps it now), not marked stale.
function answeredFresh(q, refusedAt) {
    var st = q && q.state;
    return !!st && st.status === 'success' && !st.isInvalidated && st.dataUpdatedAt >= refusedAt;
}

function judgeRefused(cache, query, refusedAt, wasCached) {
    var now = cachedNow(cache, query);
    var fresh = answeredFresh(now, refusedAt);
    if (fresh || answeredFresh(query, refusedAt)) {
        var what = keyWords(query.queryKey);
        if (bug('server-name', what + ': a request refused with 401 was left as a fresh answer') && fresh && typeof now.invalidate === 'function') {
            now.invalidate();
            applied('server-name', what + ': marked the empty answer Jellyfin keeps for a refused request stale, so it is fetched again');
        }
    } else if (now === query) {
        evidence('server-name', 'clean', keyWords(query.queryKey) + ': Jellyfin left a request refused with 401 stale');
    } else if (wasCached) {
        evidence('server-name', 'clean', keyWords(query.queryKey) + ': Jellyfin removed a request refused with 401');
    }
}

function hookRefusedQueries(client) {
    var cache = client.getQueryCache();
    onCacheEvent(client, function (event) {
        var action = event.type === 'updated' ? event.action : null, query = event.query;
        if (!action || action.type !== 'error' || !query || !unauthorized(action.error)) {
            return;
        }
        var refusedAt = (query.state && query.state.errorUpdatedAt) || Date.now(), wasCached = cachedNow(cache, query) === query;
        // The cache calls jellyfin-web's onError right after telling its listeners: looked at once that has run.
        Promise.resolve().then(function () {
            attempt('the query cache', judgeRefused, [cache, query, refusedAt, wasCached]); // failing, as Jellyfin left it
        });
    });
}

FIXES['server-name'] = function () {
    withQueryClient(hookRefusedQueries);
};
