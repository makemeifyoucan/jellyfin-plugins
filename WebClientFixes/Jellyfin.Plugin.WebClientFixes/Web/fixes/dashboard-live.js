// ================================================================== fix: dashboard-live: jellyfin-web #7561
//
// Dashboard, left open (an admin's spare screen): since 10.11 its Activity list never changes, and under Devices a
// session that ended (its page or app closed, a sign-out) or went quiet keeps its card, as if still playing, its
// time frozen, until the page is reloaded or left and opened again. The Devices widget (DevicesWidget.tsx,
// useLiveSessions.ts) fetches ['Sessions', { activeWithinSeconds: 960 }] once, then hears each Sessions message
// (api.subscribe, the SDK's socket; the server sends every session it has at each session event, unforced ones at
// most once a second) and merges the sessions jellyfin-web's own filter keeps (filterSessions.ts: active within
// 95 s, playing or signed in) into the cached list by DeviceId: replaced or added, never taken away, and two
// sessions sharing a device id end up as one. The home's Activity and Alerts lists (useLogEntries,
// ['ActivityLogEntries', params]) are fetched as the page mounts and again only when the window gets the focus back
// (staleTime 0, refetchOnMount false): nothing asks for the server's ActivityLogEntry messages, which jellyfin-web
// followed up to 10.10 (activitylog.js).
// Here each handler jellyfin-web subscribes to Sessions with through the SDK's Api (its prototype's subscribe,
// wrapped once ApiClient is set: apiClient.subscribe is a copy bound before then, which the widget doesn't use) runs
// as it is, on the dashboard with its writes to the cache noted (setQueryData). One that wrote a Devices list on
// screen (a watched ['Sessions', ...] query) is run again, dry: the cache answers that it holds no Devices list
// (getQueryData), and the handler's writes are caught, not made. updateSessions then gives the message's sessions
// that jellyfin-web's own filter keeps, unmerged, so the window and the rule stay jellyfin-web's. A list holding
// anything but those sessions is set to them, the cards it had first in their order (by session Id), then new ones
// in the server's; an empty list clears it. The list fetched as the page opened stays as it is until a message
// comes. And while the dashboard home shows its Activity lists (watched, one answered: the server gives the activity
// log to admins only), the server's ActivityLogEntry messages are asked for (apiClient.subscribe, which sends
// ActivityLogEntryStart, as 10.10 did; leaving the lists stops them, unless something of jellyfin-web's wants them
// too), and a second after a message (the entries of that second together) the lists on screen are fetched again
// (the client's own invalidateQueries, those queries only).
// Checking: a Sessions message is the situation when the list jellyfin-web had held a card the message's kept
// sessions don't include, or two of those sessions share a device id: jellyfin-web leaving exactly those sessions is
// a clean pass, anything else the bug (and the list is set, as the fix always does). An ActivityLogEntry message:
// Jellyfin starting a fetch of an Activity list on screen within the second is a clean pass; none, the bug (and they
// are fetched, as the fix always does). Watching (off): the messages are heard all the same, the bug is reported and
// repaired, and the fix is on from then on.
var ACTIVITY_JUDGE_AFTER = 1000; // after an ActivityLogEntry message: Jellyfin's time to fetch the lists anew
var liveClient = null; // jellyfin-web's query cache, once found
var activityStop = null, activityLook = null, activityJudge = null; // the messages' unsubscribe; a look due; a judgement due
var fetchesNow = null; // the Activity lists whose fetch started in this task, once a fetch (null: none yet)
var pageShows = 0; // the page shown again (visibilitychange), when TanStack fetches the lists shown again itself

// ------------------------------------------------------------------ dashboard-live: the Devices list

// The dashboard's pages (#/dashboard...), or its home alone.
function dashboardShown(home) {
    var route = routeOf(window.location.hash);
    return home ? /^\/dashboard\/?$/.test(route) : /^\/dashboard(\/|$)/.test(route);
}

function sessionsKey(key) {
    return Array.isArray(key) && key[0] === 'Sessions';
}

// The Devices list on screen under a key jellyfin-web writes (a watched query with a list cached) and the cards it
// holds, or null.
function shownSessions(client, key) {
    try {
        var q = cachedQuery(client.getQueryCache(), undefined, key);
        return q && watched(q) && Array.isArray(q.state.data) ? { query: q, cards: q.state.data } : null;
    } catch (e) {
        return null;
    }
}

// A Devices list jellyfin-web has written from a Sessions message: q, its query; before, the cards it had; kept, the
// message's sessions jellyfin-web's filter keeps. Each card should be one of those sessions (by session Id), once.
function sessionsWritten(client, q, before, kept) {
    var cards = q.state.data, ids = Object.create(null), devices = Object.create(null), shared = false;
    if (!Array.isArray(cards)) {
        return;
    }
    kept.forEach(function (s) {
        ids[s.Id] = s;
        shared = shared || devices[s.DeviceId] === true; // (or both without one)
        devices[s.DeviceId] = true;
    });
    var stray = function (c) {
        return !(c && ids[c.Id]);
    };
    // A card or session that is one of them, and the first with its Id (seen: the Ids met so far).
    var first = function (seen) {
        return function (c) {
            if (stray(c) || seen[c.Id]) {
                return false;
            }
            seen[c.Id] = true;
            return true;
        };
    };
    if (cards.length === kept.length && cards.every(first(Object.create(null)))) {
        // jellyfin-web's merge by DeviceId had something to get wrong: two sessions on one device id, or a card for
        // a session the message's don't include.
        if (shared || before.some(stray)) {
            evidence('dashboard-live', 'clean', 'jellyfin-web\'s Devices list followed the server\'s sessions');
        }
        return;
    }
    var gone = cards.filter(stray).length;
    var what = gone ? gone + ' card' + (gone > 1 ? 's' : '') + ' of sessions that ended or went quiet' : 'sessions sharing a device id as one card';
    if (!bug('dashboard-live', 'a Sessions message left ' + what + ' under Devices')) {
        return;
    }
    // The sessions, those with a card first in the cards' order, then the others in the server's.
    client.setQueryData(q.queryKey, before.concat(kept).filter(first(Object.create(null))).map(function (c) { return ids[c.Id]; }));
    applied('dashboard-live', 'Devices: ' + (gone ? 'took off ' + what : 'showed ' + what.replace(' as one card', ' apart')));
}

// A Sessions handler's run (run) on the dashboard: as it is, each write to a Devices list noted (the list on screen,
// or null). One that wrote a list on screen is run again dry: no Devices list cached (getQueryData) and its writes
// caught, not made (setQueryData; an updater is given no list, as setQueryData would then). useLiveSessions'
// updateSessions, with no list to merge into, then gives the sessions filterSessions keeps, to look at each list by.
function sessionsHeard(client, run) {
    var lists = [], kept = [];
    var result = whileSwapped(client, 'setQueryData', function (set) {
        return function (key) {
            if (sessionsKey(key)) {
                lists.push(shownSessions(client, key));
            }
            return set.apply(this, arguments);
        };
    }, run);
    if (!lists.some(Boolean)) {
        return result;
    }
    try { // jellyfin-web's run, run again dry by the fix, is a step the fix takes: failing, listed
        whileSwapped(client, 'getQueryData', function (get) {
            return function (key) {
                return sessionsKey(key) ? undefined : get.apply(this, arguments);
            };
        }, function () {
            whileSwapped(client, 'setQueryData', function () {
                return function (key, data) {
                    if (sessionsKey(key)) {
                        kept.push(typeof data === 'function' ? data(undefined) : data);
                    }
                };
            }, run);
        });
        if (kept.length === lists.length) { // the same writes as the run's, in the same order
            lists.forEach(function (b, i) {
                if (b && Array.isArray(kept[i])) {
                    sessionsWritten(client, b.query, b.cards, kept[i]);
                }
            });
        }
    } catch (e) {
        hookFailed('a Sessions message', e); // the lists as jellyfin-web left them
    }
    return result;
}

// jellyfin-web's Sessions handlers given to the SDK's Api (useLiveSessions' api.subscribe), each wrapped as it
// subscribes, and run through sessionsHeard on the dashboard. Whether the Api was found.
function hookSessionMessages(apiClient) {
    var sdk = apiClient && apiClient._sdk, proto = sdk && typeof sdk === 'object' ? Object.getPrototypeOf(sdk) : null;
    var subscribe = proto && proto.subscribe;
    if (typeof subscribe !== 'function') {
        return false;
    }
    if (!subscribe.__wcfSessions) {
        proto.subscribe = keepMarks(function (types, onMessage) {
            var args = arguments;
            if (Array.isArray(types) && types.indexOf('Sessions') >= 0 && typeof onMessage === 'function') {
                args = Array.prototype.slice.call(arguments);
                args[1] = function (msg) {
                    var self = this, call = arguments, client = liveClient;
                    var run = function () {
                        return onMessage.apply(self, call);
                    };
                    return client && msg && msg.MessageType === 'Sessions' && dashboardShown(false) ? sessionsHeard(client, run) : run();
                };
            }
            return subscribe.apply(this, args);
        }, subscribe);
        proto.subscribe.__wcfSessions = true;
        W.found.sessionMessages = true;
    }
    return true;
}

// ------------------------------------------------------------------ dashboard-live: the Activity and Alerts lists

// The dashboard home's Activity and Alerts lists on screen: watched ['ActivityLogEntries', ...] queries.
function shownActivity(client) {
    if (!dashboardShown(true)) {
        return [];
    }
    try {
        return client.getQueryCache().findAll({ queryKey: ['ActivityLogEntries'] }).filter(watched);
    } catch (e) {
        return [];
    }
}

// The server's ActivityLogEntry messages asked for while the home shows an Activity list the server answered, and
// stopped once it shows none. Looked at a moment after each change of an Activity list (followActivity).
function followActivity(client) {
    var shown = shownActivity(client), apiClient = window.ApiClient;
    if (!shown.length) {
        var stop = activityStop;
        activityStop = null;
        if (stop) {
            try {
                stop(); // ActivityLogEntryStop, if nothing else subscribed to them
            } catch (e) { /* the socket gone already */ }
        }
        return;
    }
    if (activityStop || !apiClient || typeof apiClient.subscribe !== 'function' || !shown.some(function (q) { return q.state.status === 'success'; })) {
        return;
    }
    try {
        var unsubscribe = apiClient.subscribe(['ActivityLogEntry'], function () { activityHeard(client); });
        activityStop = typeof unsubscribe === 'function' ? unsubscribe : noop;
    } catch (e) { /* no messages: nothing judged */ }
}

function lookAtActivity(client) {
    if (!activityLook) {
        activityLook = setTimeout(function () {
            activityLook = null;
            followActivity(client);
        }, 0);
    }
}

// A fetch of an Activity list starting (Jellyfin's or the fix's): counted (q.__wcfFetches), and noted for the rest
// of this task, which runs the other handlers of the same message: a handler of Jellyfin's ahead of this fix's starts
// its fetch before the fix hears the message.
function activityFetchStarted(q) {
    q.__wcfFetches = (q.__wcfFetches || 0) + 1;
    if (!fetchesNow) {
        fetchesNow = [];
        Promise.resolve().then(function () { fetchesNow = null; });
    }
    fetchesNow.push(q);
}

// An ActivityLogEntry message: the Activity lists on screen, and the fetches Jellyfin had started of each before
// the message, judged ACTIVITY_JUDGE_AFTER on (a message during that wait is judged with it); not where the page
// was shown again meanwhile (refetchOnWindowFocus fetches them, whatever the message).
function activityHeard(client) {
    var shown = activityJudge ? [] : shownActivity(client);
    if (!shown.length) {
        return;
    }
    var fetches = shown.map(function (q) {
        return (q.__wcfFetches || 0) - (fetchesNow ? fetchesNow.filter(function (f) { return f === q; }).length : 0);
    });
    var shows = pageShows;
    activityJudge = setTimeout(function () {
        activityJudge = null;
        if (shows === pageShows) {
            judgeActivity(client, shown, fetches);
        }
    }, ACTIVITY_JUDGE_AFTER);
}

function judgeActivity(client, shown, fetches) {
    var cache = client.getQueryCache(), still = dashboardShown(true) ? shown.filter(function (q) {
        return cachedNow(cache, q) === q && watched(q);
    }) : [];
    if (!still.length) {
        return; // the lists left (another page, signed out): nothing to tell
    }
    if (shown.some(function (q, i) { return (q.__wcfFetches || 0) > fetches[i]; })) {
        evidence('dashboard-live', 'clean', 'Jellyfin fetched the dashboard\'s Activity again after a new entry');
        return;
    }
    if (!bug('dashboard-live', 'a new activity entry left the dashboard\'s Activity as it was')) {
        return;
    }
    try {
        ignoreFailure(ownInvalidate(client, { queryKey: ['ActivityLogEntries'], predicate: function (q) { return still.indexOf(q) >= 0; } }));
    } catch (e) {
        hookFailed('the dashboard\'s Activity', e); // as Jellyfin left it
        return;
    }
    applied('dashboard-live', 'Activity: fetched again after a new entry');
}

// ------------------------------------------------------------------ dashboard-live: the hooks

// The query cache, kept for the Devices lists; its events for an Activity list: each fetch started (the fix's own
// too: a message's count before it is taken as the message comes), and the messages followed again a moment after
// a list is watched, left, answered or removed.
function hookLiveLists(client) {
    liveClient = client;
    onCacheEvent(client, function (event) {
        var q = event.query, key = q && q.queryKey, action = event.type === 'updated' ? event.action : null;
        if (!Array.isArray(key) || key[0] !== 'ActivityLogEntries') {
            return;
        }
        if (action && action.type === 'fetch') {
            activityFetchStarted(q);
        }
        if (/^observer(Added|Removed)$|^removed$/.test(event.type) || (action && action.type === 'success')) {
            lookAtActivity(client);
        }
    });
    onVisible(function () {
        pageShows++;
    });
    lookAtActivity(client); // lists shown before the cache was found
}

// The Devices list's handler is wrapped once jellyfin-web sets ApiClient (its SDK Api made just before; looked for
// again a moment later otherwise), long before the dashboard subscribes.
FIXES['dashboard-live'] = function () {
    whenSet('ApiClient', function (apiClient) {
        if (!hookSessionMessages(apiClient)) {
            setTimeout(function () { hookSessionMessages(window.ApiClient); }, 0);
        }
    });
    withQueryClient(hookLiveLists);
};
