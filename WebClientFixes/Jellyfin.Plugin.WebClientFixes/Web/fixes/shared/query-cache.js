// ================================================================== shared: the query cache
// jellyfin-web's query cache (TanStack Query, 12.x). Not a global: it is the `client` prop of the provider at the top
// of the React tree rendered into #reactRoot. The container keeps the root fiber React made it with; the tree on
// screen hangs off that fiber's FiberRoot (stateNode.current, which every render swaps), so the provider is found
// there within a few fibers as soon as React's first render fills #reactRoot (watched for that; given up after a
// minute or so of changes without it).
function findQueryClient(root) {
    var key = root ? Object.keys(root).filter(function (k) { return k.indexOf('__reactContainer$') === 0; })[0] : null;
    var top = key ? root[key] : null;
    var queue = top ? [(top.stateNode && top.stateNode.current) || top] : [], seen = 0;
    while (queue.length && seen < 500) {
        var fiber = queue.shift();
        seen++;
        var client = fiber && fiber.memoizedProps && fiber.memoizedProps.client;
        if (client && (typeof client.query === 'function' || typeof client.fetchQuery === 'function') && typeof client.getQueryCache === 'function' && typeof client.invalidateQueries === 'function') {
            return client;
        }
        if (fiber && fiber.child) {
            queue.push(fiber.child);
        }
        if (fiber && fiber.sibling) {
            queue.push(fiber.sibling);
        }
    }
    return null;
}

var withQueryClient = waitFor('queryClient', 'the query cache', function (found) {
    var observer = null, looks = 0;
    var look = function () {
        var client = findQueryClient(document.getElementById('reactRoot'));
        if (!client) {
            if (++looks > 300 && observer) {
                observer.disconnect();
                say('jellyfin-web\'s query cache was not found');
            }
            return false;
        }
        if (observer) {
            observer.disconnect();
        }
        found(client);
        return true;
    };
    if (look() || typeof MutationObserver !== 'function') {
        return;
    }
    observer = new MutationObserver(look);
    observer.observe(document.getElementById('reactRoot') || document.documentElement, { childList: true, subtree: true });
});

// How long Jellyfin counts an answer fresh and acts on a watch-status change, which home-rows and random-sort judge
// it by.
var JELLYFIN_STALE_TIME = 60000; // jellyfin-web's queryClient default, where the query or the client can't say
var USER_DATA_JUDGE_AFTER = 1500; // Jellyfin's time to mark queries stale after a UserDataChanged message
var PAGE_LOADED = Date.now(); // an answer from before this was saved before the page loaded (this script runs first)

// The client's default staleTime, as its options have it.
function defaultStaleTime(client) {
    try {
        return client.getDefaultOptions().queries.staleTime;
    } catch (e) {
        return JELLYFIN_STALE_TIME;
    }
}

// The staleTime that options (a query's, or an observer's) give query q, worked out where it is a function
// (undefined where it fails); undefined where they set none.
function staleTimeIn(options, q) {
    var t = options ? options.staleTime : undefined;
    if (typeof t === 'function') {
        try {
            t = t(q);
        } catch (e) {
            t = undefined;
        }
    }
    return t;
}

// fn(filters) each time queries are marked stale through the client (its invalidateQueries: Jellyfin's handlers and
// buttons, other fixes' calls), before they are; a function it returns runs once they are, and NO_REFRESH keeps the
// call from marking anything. One wrapper for every fix; a fix's own calls that no fix is to hear go round it (ownInvalidate).
var invalidateFns = null, clientInvalidate = null, NO_REFRESH = {};

function onInvalidate(client, fn) {
    if (!invalidateFns) {
        invalidateFns = [];
        clientInvalidate = client.invalidateQueries;
        client.invalidateQueries = keepMarks(function (filters) {
            var what = 'the query cache refreshing';
            var afters = invalidateFns.map(function (f) {
                return attempt(what, f, [filters]); // failing, that fix hears nothing of this call
            });
            if (afters.indexOf(NO_REFRESH) >= 0) {
                return Promise.resolve();
            }
            var result = clientInvalidate.apply(this, arguments);
            callEach(afters.filter(function (after) { return typeof after === 'function'; }), [], what);
            return result;
        }, clientInvalidate);
    }
    invalidateFns.push(fn);
}

// A fix marking queries stale itself: through the client's own invalidateQueries, which no fix's onInvalidate hears.
function ownInvalidate(client, filters) {
    return (clientInvalidate || client.invalidateQueries).call(client, filters);
}

// fn(userId, list, byId) at each UserDataChanged message (the server's word that a user's played, position or
// favourite changed), heard on jellyfin-web's own websocket subscription (apiClient.subscribe) through one
// subscription for every fix: list, the message's user data; byId, item id (idOf) -> the user data naming it. The
// subscription is window.ApiClient's, made as it is set; switching server sets another (ServerConnections'
// setLocalApiClient, whose messages jellyfin-web's own handlers follow as useApi changes): hearUserData(window.ApiClient)
// moves it to the one set now, from each fix listening (as a home row or a Random view loads).
var userDataFns = null, userDataClient = null, userDataStop = null;

function onUserDataChanged(fn) {
    if (!userDataFns) {
        userDataFns = [];
        whenSet('ApiClient', hearUserData);
    }
    userDataFns.push(fn);
}

function hearUserData(apiClient) {
    if (!userDataFns || !apiClient || apiClient === userDataClient || typeof apiClient.subscribe !== 'function') {
        return; // no fix listening, heard already, or no messages to hear
    }
    var stop = userDataStop;
    userDataClient = apiClient;
    userDataStop = null;
    try {
        if (stop) {
            stop(); // the server before's: its user's messages are another user's
        }
    } catch (e) { /* its socket gone already */ }
    try {
        var unsubscribe = apiClient.subscribe(['UserDataChanged'], function (msg) {
            var data = msg && msg.Data, list = data && data.UserDataList, byId = {};
            if (!data || !Array.isArray(list) || !data.UserId) {
                return;
            }
            list.forEach(function (u) {
                if (u && u.ItemId) {
                    byId[idOf(u.ItemId)] = u;
                }
            });
            callEach(userDataFns, [data.UserId, list, byId], 'user data changing');
        });
        userDataStop = typeof unsubscribe === 'function' ? unsubscribe : null;
    } catch (e) { /* no messages heard */ }
}

// Puts a UserDataChanged message's user data (as the server now has it: played, position, favourite; byId, by item
// id) into the items of query q's answer that it names.
function putUserData(q, byId) {
    var answer = q.state.data, items = answer && answer.Items, updated = null;
    if (!Array.isArray(items) || typeof q.setData !== 'function') {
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
}

// A query in the cache: by its hash where the cache looks that up (queryCache.get), else by its key.
function cachedQuery(cache, hash, key) {
    return hash !== undefined && typeof cache.get === 'function' ? cache.get(hash) : cache.find({ queryKey: key, exact: true });
}

// The query the cache holds under a query's key now (itself, another made since it was removed, or none).
function cachedNow(cache, query) {
    return cachedQuery(cache, query.queryHash, query.queryKey);
}

// Whether a page shows a query: something of jellyfin-web's (a useQuery's observer) watches it.
function watched(q) {
    return typeof q.getObserversCount === 'function' && q.getObserversCount() > 0;
}

// The user-scoped queries (['User', id, ...]) with an answer cached that test(key) picks: of one user, given their id.
function userQueries(client, userId, test) {
    var user = userId === undefined ? null : idOf(userId);
    try {
        return client.getQueryCache().findAll({ queryKey: ['User'] }).filter(function (q) {
            return test(q.queryKey) && q.state && q.state.status === 'success' && (user === null || idOf(q.queryKey[1]) === user);
        });
    } catch (e) {
        return [];
    }
}

// Jellyfin is getting the query anew, or has marked it stale for that.
function refreshing(q) {
    return q.state.isInvalidated || q.state.fetchStatus === 'fetching';
}

// A query's key as the server log names it: its words, without the user and item ids.
function keyWords(key) {
    return (Array.isArray(key) ? key : [key]).filter(function (k) {
        return typeof k === 'string' && !/^[0-9a-f]{32}$/.test(idOf(k));
    }).join(' ') || 'a query';
}

// The modern library page's items (12.x): LibraryProvider (apps/modern/features/libraries/hooks/useLibrary.tsx),
// mounted once for the whole modern app (AppLayout.tsx; the legacy and TV layouts have none), loads the view shown
// through one useQuery (useGetItemsViewByType), keyed ['User', <user id>, 'Items', <library id>, 'ViewByType', <view
// type>, { itemType, libraryViewSettings }], the view's settings (sort, filters, page, view mode, image type) being
// kept in localStorage under '<view type> - <settings key>' (getSettingsKey): the view type 'movies' where it is
// undefined (off the library pages, the query disabled); the settings key (useCurrentTab) 'livetv' where the URL's
// collectionType is livetv (Live TV from the menu), else the library id. libraryView(key): { view: that
// localStorage name, type: the view type, settings } for such a key, else null.
function libraryView(key) {
    var last = Array.isArray(key) && key.length === 7 && key[0] === 'User' && key[2] === 'Items' && key[4] === 'ViewByType' ? key[6] : null;
    var settings = last && typeof last === 'object' ? last.libraryViewSettings : null;
    if (!settings || typeof settings !== 'object') {
        return null;
    }
    var place = /[?&]collectionType=livetv(&|$)/.test(window.location.hash) ? 'livetv' : key[3];
    return { view: (key[5] || 'movies') + ' - ' + place, type: key[5], settings: settings };
}

// fn(event) at each of the query cache's events (TanStack's: a query added or removed, updated with its action, an
// observer added or removed), through one subscription for every fix. A fix failing there leaves jellyfin-web's own
// handling to go on.
var cacheEventFns = null;

function onCacheEvent(client, fn) {
    if (!cacheEventFns) {
        var cache = client.getQueryCache();
        if (!cache || typeof cache.subscribe !== 'function') {
            return;
        }
        cacheEventFns = [];
        cache.subscribe(function (event) {
            if (event) {
                callEach(cacheEventFns, [event], 'the query cache');
            }
        });
    }
    cacheEventFns.push(fn);
}

// fn(query, view, beforeView, observer) each time a library view's query gets an observer: LibraryProvider's one
// observer moving to it as the provider's key changes (beforeView: the library view it was on), or a new observer's
// first query (beforeView: null; the provider mounting reads the view's saved settings at once). Heard on the
// query cache's observerAdded, through one listener for every fix.
var viewMoveFns = null;

function onLibraryViewMove(client, fn) {
    if (!viewMoveFns) {
        viewMoveFns = [];
        onCacheEvent(client, function (event) {
            var observer = event.type === 'observerAdded' ? event.observer : null;
            var view = observer && event.query ? libraryView(event.query.queryKey) : null;
            var before = view ? observer.__wcfLibraryQuery || null : null;
            if (!view || before === event.query) {
                return; // another query's, or the same observer subscribing again
            }
            observer.__wcfLibraryQuery = event.query;
            callEach(viewMoveFns, [event.query, view, before && libraryView(before.queryKey), observer], 'a library view moving');
        });
    }
    viewMoveFns.push(fn);
}

// fn(view, beforeView, observer, options) as LibraryProvider renders a library view other than the one its observer
// is on. useQuery (useBaseQuery) makes the observer once and, at each render, asks it for the result to show
// (getOptimisticResult(options), which builds that render's query), moving it onto that query with setOptions only in
// the effect after the render: so the observer's query (getCurrentQuery) is still the one shown until then
// (beforeView), and fn runs before the cache is asked for the new one. Also once as the observer is found (beforeView
// null, options the observer's), after a render: as it subscribes to its first query (onLibraryViewMove), the
// provider mounting (it reads the view's saved settings at once), or, where it subscribed before the query cache was
// found (React can run its effects in the task that filled #reactRoot), among the library views' queries' observers
// as it is found; and to a fn added after that, as it is added.
var viewRenderFns = null, libraryObserver = null;

function onLibraryRender(client, fn) {
    if (!viewRenderFns) {
        viewRenderFns = [];
        var found = function (query, view, beforeView, observer) {
            if (observer.__wcfRenders || typeof observer.getOptimisticResult !== 'function' || typeof observer.getCurrentQuery !== 'function') {
                return; // heard at its renders already, or an observer of another shape
            }
            observer.__wcfRenders = true;
            beforeMethod(observer, 'getOptimisticResult', function (self, args) {
                var options = args[0], shown = self.getCurrentQuery();
                var next = shown && options && options.queryHash !== shown.queryHash ? libraryView(options.queryKey) : null;
                if (next) {
                    callEach(viewRenderFns, [next, libraryView(shown.queryKey), self, options], 'a library view');
                }
            });
            libraryObserver = observer;
            callEach(viewRenderFns, [view, null, observer, observer.options], 'a library view');
        };
        onLibraryViewMove(client, found);
        client.getQueryCache().findAll({ queryKey: ['User'] }).forEach(function (q) {
            var view = libraryView(q.queryKey);
            (view && Array.isArray(q.observers) ? q.observers : []).forEach(function (observer) {
                found(q, view, null, observer);
            });
        });
    }
    viewRenderFns.push(fn);
    if (libraryObserver) {
        callEach([fn], [libraryView(libraryObserver.getCurrentQuery().queryKey), null, libraryObserver, libraryObserver.options], 'a library view');
    }
}
