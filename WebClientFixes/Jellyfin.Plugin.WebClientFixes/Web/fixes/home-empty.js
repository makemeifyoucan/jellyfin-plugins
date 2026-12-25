// ================================================================== fix: home-empty: not reported
//
// Phones (the Android app, a phone's browser in fullscreen), and any window that crosses 900 px wide just then: back
// from a video watched in landscape, the home screen stays empty, without an error, when its library list is over a
// minute old. jellyfin-web 12.x's side menu (ResponsiveDrawer) is a fixed one at 900 px wide and over and a swiped
// one under, and the menu's library list watches ['User', id, 'Views'] (useUserViews). Back on the home screen
// with that list stale, the menu fetches it again, and the home screen waits on the same query (homesections.js
// loadSections: queryClient.fetchQuery; query, on master), which joins that fetch. The phone turns upright as the
// video page closes, the fixed menu goes, and with it the fetch's last watcher: TanStack Query 5 cancels the fetch
// (Query.removeObserver: cancel({ revert: true }), the request aborted), and a call that joined it rejects with the
// CancelledError (one that started the fetch gets the list it had), which loadSections only logs. Here a fetchQuery
// or query call waiting on a fetch that lost its last watcher meanwhile, and rejected with that CancelledError, is
// made again (three times at most), which fetches the list anew or joins the new menu's fetch. Any other failure,
// and a cancellation with the watchers still there (a sign-out removing the query), is left as Jellyfin's.
// Checking: a call that joined a fetch that was cancelled as its last watcher went is the situation; the call
// answering is a clean pass, the CancelledError the bug. Watching (off): the CancelledError is reported, and from
// then on the call is made again.
var HOME_EMPTY_TRIES = 3;

// TanStack Query's CancelledError (retryer.ts), as a minified bundle has it: its message, and revert and silent.
function cancelledFetch(e) {
    return !!e && typeof e === 'object' && e.message === 'CancelledError' && 'revert' in e && !e.silent;
}

// Whether a query has a fetch under way.
function underWay(q) {
    return !!q && !!q.state && q.state.fetchStatus !== 'idle';
}

function hookHomeEmpty(client) {
    var cache = client.getQueryCache();
    // A query losing its last watcher is marked (a new mark each time), with whether its fetch was cancelled then and
    // there (TanStack puts the query back as it was, fetchStatus idle, before telling the cache).
    onCacheEvent(client, function (event) {
        var q = event.type === 'observerRemoved' && event.query;
        if (q && typeof q.getObserversCount === 'function' && q.getObserversCount() === 0) {
            q.__wcfCut = { cancelled: !underWay(q) };
        }
    });
    ['fetchQuery', 'query'].forEach(function (name) {
        var original = client[name];
        if (typeof original !== 'function') {
            return;
        }
        client[name] = keepMarks(function (options) {
            var self = this, args = arguments, tries = 0, hash;
            try { // the hash the call files the query under, for looking it up without a scan of the cache
                hash = options.queryHash || client.defaultQueryOptions(options).queryHash;
            } catch (e) { /* looked up by its key */ }
            var find = function () {
                try {
                    return cachedQuery(cache, hash, options.queryKey);
                } catch (e) {
                    return null;
                }
            };
            var fetchOnce = function () {
                var joined = underWay(find());
                var p = original.apply(self, args), q = find();
                // Answered from the cache (or not a promise): nothing to wait on.
                if (!underWay(q) || !p || typeof p.then !== 'function') {
                    return p;
                }
                var seen = q.__wcfCut, what = keyWords(q.queryKey);
                var cut = function () { // the query's last watcher went while the call waited
                    return q.__wcfCut !== seen ? q.__wcfCut : null;
                };
                return p.then(function (data) {
                    var c = cut();
                    if (joined && c && c.cancelled) {
                        evidence('home-empty', 'clean', 'Jellyfin answered a page waiting on ' + what + ' after its fetch was cancelled as the side menu changed');
                    }
                    return data;
                }, function (e) {
                    if (!cut() || !cancelledFetch(e) || tries >= HOME_EMPTY_TRIES ||
                        !bug('home-empty', what + ' cancelled under a page waiting on it, as the side menu changed')) {
                        throw e;
                    }
                    tries++;
                    applied('home-empty', 'fetched ' + what + ' again, which the side menu changing had cancelled while the page waited on it');
                    return fetchOnce();
                });
            };
            return fetchOnce();
        }, original);
    });
}

FIXES['home-empty'] = function () {
    withQueryClient(hookHomeEmpty);
};

// ################################################################## fixes for TVs
