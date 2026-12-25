// ================================================================== fix: home-rows: jellyfin-web #8498, #8543
//
// Jellyfin 12.x loads the home screen's Continue Watching, Next Up and Recently Added through its query cache
// (queryClient.fetchQuery in 12.4, queryClient.query on master since jellyfin-web #8862, TanStack Query's newer name,
// which doesn't go through fetchQuery; the useQuery hooks for them, useResumeItems and the like, aren't used yet;
// keys ['User', id, 'ResumeItems' | 'NextUp' | 'LatestMedia', ...]), which counts an answer as fresh for a minute
// (staleTime) and keeps it across reloads: saved to IndexedDB, and restored as the page loads (the persister's
// hydrate builds each saved query with its answer and the time it came, dataUpdatedAt). A watch-status change
// (UserDataChanged, or marking something played here) marks only ['User', id, 'Items'] stale, so for up to a
// minute, even after a refresh, a finished episode stays in Continue Watching and a watched one in Recently
// Added. Here, when Jellyfin marks ['User', id, 'Items'] stale (its invalidateQueries, wrapped), that user's cached
// home rows are marked stale with it, so the home screen fetches them anew the next time it loads them. And each
// row restored with an answer from before the page loaded (or stamped later than now: the device's clock set back
// since) is marked stale as it is restored (Query.invalidate: nothing is fetched then), heard on the query cache's
// own events: 'added' as hydrate builds it, or 'updated' with setState where a useQuery built it first, and looked
// for once when the cache is found. That answer may predate a change no handler was there to hear. Marked stale, a
// row is fetched anew however Jellyfin loads it (fetchQuery, query, a useQuery mounting), unless its staleTime is
// 'static'. Otherwise the rows keep Jellyfin's cache. It counts as stepping in when the answer Jellyfin would still
// have shown (younger than the row's staleTime as its fetch begins) turns out out of date as the fetch ends.
// Checking: a watch-status change after which Jellyfin leaves the rows' cached answers valid is the bug, and so is
// a restored answer it would have shown that turns out out of date (with no UserDataChanged message heard in
// between, which could be what changed it); Jellyfin marking the rows stale itself, or fetching them with a
// staleTime of its own (the query's options as its fetch begins, unlike the client's defaults), is a clean pass.
// A watch-status change is a UserDataChanged message (heard on jellyfin-web's own websocket subscription,
// apiClient.subscribe) that changes an item's Played or PlaybackPositionTicks from what was last heard or cached: a
// favourite (whose button marks ['User', id, 'Items'] stale itself, and whose message changes neither) isn't one.
// Jellyfin gets 1.5 s from the message; only rows it would still have served as they were just before count (an
// answer younger than its staleTime for the whole wait, not marked stale: the image editor and the home screen
// settings mark every query stale, which says nothing about watch-status changes), and still in the cache once
// judged (signing out or a language change clears it). Checking still marks the rows stale as when on, once
// judged, or at once for any other ['User', id, 'Items'] mark. Watching (off): the cache runs as Jellyfin has it
// until the watch-status bug is seen.
var HOME_ROWS = { ResumeItems: 'Continue Watching', NextUp: 'Next Up', LatestMedia: 'Recently Added' };
var watchStates = {}; // item id -> { state, at }: its watch state as last heard in a UserDataChanged message
var judging = false; // a watch-status change is being judged

// ------------------------------------------------------------------ home-rows: rows marked stale and their fetches

function homeRowOf(key) {
    return Array.isArray(key) && key[0] === 'User' && Object.prototype.hasOwnProperty.call(HOME_ROWS, key[2]) ? key[2] : null;
}

// What a row shows: its items and their watch state.
function rowSignature(data) {
    var items = Array.isArray(data) ? data : (data && Array.isArray(data.Items) ? data.Items : []);
    return items.map(function (i) {
        return (i && i.Id) + ':' + watchStateOf(i && i.UserData);
    }).join(',');
}

// How long Jellyfin counts a row's answer fresh: the staleTime in the query's options (the client's defaults under
// the row's own, as the query has them once fetched or watched), worked out where it is a function. Options
// without one (neither the client nor the row sets it): TanStack Query's own default, 0, stale at once.
function staleTimeOf(q) {
    if (!q.options) {
        return JELLYFIN_STALE_TIME;
    }
    var t = staleTimeIn(q.options, q);
    return t === undefined || t === null ? 0 : t;
}

// Whether Jellyfin would still serve the row's answer as it is at the time at ('static': it never goes stale).
function servedAt(q, at) {
    var t = staleTimeOf(q);
    return t === 'static' || q.state.dataUpdatedAt + t > at;
}

// Whether Jellyfin fetches the row with a staleTime of its own, not the client's default.
function ownStaleTime(client, q) {
    var t = q.options ? q.options.staleTime : undefined;
    return t !== undefined && t !== defaultStaleTime(client);
}

// Notes what a row showed as this fix marks it stale, for its next fetch: q.__wcfMark = { showed, restored (an
// answer saved before the page loaded), served (set as the fetch begins: rowFetching) }, until the fetch ends
// (rowFetched). A row with a mark is one this fix marked stale and Jellyfin hasn't fetched since.
function noteShown(q, restored) {
    q.__wcfMark = { showed: rowSignature(q.state.data), restored: restored, served: false };
}

// The user's home rows that have an answer cached, and of those the ones Jellyfin left valid (still valid, or
// marked stale by this fix and not fetched since); null when none is cached.
function validHomeRows(client, userId) {
    var rows = homeRowsOf(client, userId);
    return rows.length ? rows.filter(function (q) { return !q.state.isInvalidated || q.__wcfMark; }) : null;
}

// Marks rows stale (the client's own invalidateQueries, which no fix hears), noting what each showed for the fetch
// that follows. One call for them all, under the user's key and picking exactly those rows: the query cache is gone
// through once to mark them and once to refetch, not twice per row.
function staleHomeRows(client, userId, rows) {
    var marking = rows.filter(function (q) {
        return !q.__wcfMark; // the others: marked already, not fetched since
    });
    if (!marking.length) {
        return;
    }
    marking.forEach(function (q) {
        noteShown(q, false);
    });
    try {
        ignoreFailure(ownInvalidate(client, { queryKey: ['User', userId], predicate: function (q) { return marking.indexOf(q) >= 0; } }));
    } catch (e) {
        marking.forEach(function (q) {
            q.__wcfMark = null; // not marked stale after all: judged again at the next look
        });
        hookFailed('the home rows', e); // they keep their answers
    }
}

// A row restored with an answer saved before the page loaded, which Jellyfin would serve as it is (a success not
// marked stale, not being fetched anew), is marked stale for its next load. Restored before the page loaded means
// its own answer: one fetched since is newer than the page, and hydrate gives a cached query a saved answer only
// where it has none newer. So is one stamped later than now: saved before the device's clock was set back, which
// Jellyfin would count fresh until the clock catches up (no answer fetched since can be).
function staleRestored(q) {
    var st = q.state;
    if (q.__wcfMark || !st || st.status !== 'success' || refreshing(q) || typeof q.invalidate !== 'function') {
        return;
    }
    if (!(st.dataUpdatedAt < PAGE_LOADED || st.dataUpdatedAt > Date.now())) {
        return;
    }
    q.invalidate();
    noteShown(q, true);
}

// A row's fetch begins, its options set as Jellyfin asks: a staleTime of Jellyfin's own is a clean pass; for a row
// this fix marked stale, whether Jellyfin would have shown the answer it had instead.
function rowFetching(client, q) {
    if (ownStaleTime(client, q)) {
        evidence('home-rows', 'clean', 'Jellyfin sets how long ' + HOME_ROWS[q.queryKey[2]] + ' stays fresh');
    }
    if (q.__wcfMark) {
        q.__wcfMark.served = servedAt(q, Date.now());
    }
}

// A row's fetch ended. For a row this fix marked stale whose answer Jellyfin would have shown, an answer that shows
// something else is the fix stepping in, and for a restored one the bug too, unless a watch-status change came in
// between (userDataChanged): then the answer may have been right as it was restored. Failed: Jellyfin shows its
// own error.
function rowFetched(q, succeeded) {
    var mark = q.__wcfMark;
    if (!mark) {
        return;
    }
    q.__wcfMark = null;
    if (!succeeded || !mark.served || rowSignature(q.state.data) === mark.showed) {
        return;
    }
    var row = HOME_ROWS[q.queryKey[2]];
    if (mark.restored) {
        evidence('home-rows', 'bug', row + ': the answer saved before the page loaded was out of date');
    }
    applied('home-rows', row + ': the cached row was out of date');
}

// The query cache's events for a home row: one restored marked stale (repairing), and each fetch looked at (a
// success that is the fetch's, not setQueryData's).
function rowEvent(client, event) {
    var q = event && event.query;
    if (!q || !q.state || !homeRowOf(q.queryKey)) {
        return; // every other query's events: nothing more looked at
    }
    var action = event.type === 'updated' ? event.action : null;
    if (event.type === 'added' || (action && action.type === 'setState')) {
        if (repairing('home-rows')) {
            staleRestored(q);
        }
    } else if (action && action.type === 'fetch') {
        hearUserData(window.ApiClient); // checking or watching: the messages of the server whose home this is
        rowFetching(client, q);
    } else if (action && (action.type === 'error' || (action.type === 'success' && !action.manual))) {
        rowFetched(q, action.type === 'success');
    }
}

// ------------------------------------------------------------------ home-rows: watch-status changes

// Every home row with an answer cached (of one user, given their id).
function homeRowsOf(client, userId) {
    return userQueries(client, userId, homeRowOf);
}

function watchStateOf(userData) {
    return (userData && userData.Played ? 1 : 0) + ':' + ((userData && userData.PlaybackPositionTicks) || 0);
}

// userQueries' test for every query.
function anyKey() {
    return true;
}

// Each wanted item's watch state in the freshest of the user's cached answers that has it: id -> { state, at }.
// wanted: keyed by their ids. The cache is gone through once for them all (marking a series played names every
// episode).
function cachedWatchStates(client, userId, wanted) {
    var found = {};
    userQueries(client, userId, anyKey).forEach(function (q) {
        var data = q.state.data, at = q.state.dataUpdatedAt;
        var items = !data ? [] : Array.isArray(data) ? data : (Array.isArray(data.Items) ? data.Items : [data]);
        for (var i = 0; i < items.length; i++) {
            var item = items[i], id = item && item.UserData && item.Id ? idOf(item.Id) : '';
            if (id && wanted[id] && !(found[id] && found[id].at >= at)) {
                found[id] = { state: watchStateOf(item.UserData), at: at };
            }
        }
    });
    return found;
}

// Whether a UserDataChanged message (list; byId, the items it names) changes an item's watch state from what was
// last heard or cached (an item known to neither tells nothing); what it says is remembered for the next one.
function changesWatchState(client, userId, list, byId, now) {
    var changed = false, cachedStates = cachedWatchStates(client, userId, byId);
    list.forEach(function (u) {
        if (!u || !u.ItemId) {
            return;
        }
        var id = idOf(u.ItemId), heard = watchStates[id], cached = cachedStates[id];
        var before = heard && (!cached || heard.at >= cached.at) ? heard : cached;
        if (before && before.state !== watchStateOf(u)) {
            changed = true;
        }
        watchStates[id] = { state: watchStateOf(u), at: now };
    });
    return changed;
}

// The user's rows as Jellyfin's cache had them just before a watch-status change: answers it would still serve as
// they are by the judgement (younger than their staleTime until then), not marked stale, or marked stale by a call
// of Jellyfin's within the last second (the message's own handlers may have run before this one). Rows marked
// stale here, or by anything else before, tell nothing.
function rowsBefore(client, userId, at) {
    return homeRowsOf(client, userId).filter(function (q) {
        if (q.__wcfMark || !servedAt(q, at + USER_DATA_JUDGE_AFTER)) {
            return false;
        }
        return !q.state.isInvalidated || (q.__wcfStaleAt !== undefined && at - q.__wcfStaleAt <= 1000);
    });
}

// Checking or watching: a UserDataChanged message (onUserDataChanged) was heard. A watch-status change is judged
// USER_DATA_JUDGE_AFTER on, one at a time.
function userDataChanged(client, userId, list, byId) {
    var now = Date.now();
    if (fixing('home-rows')) {
        return;
    }
    // The user's rows restored and not fetched since: what their next fetch brings may be this change, made after
    // the page loaded, so it no longer tells whether the saved answer was out of date (rowFetched).
    homeRowsOf(client, userId).forEach(function (q) {
        if (q.__wcfMark) {
            q.__wcfMark.restored = false;
        }
    });
    if (!changesWatchState(client, userId, list, byId, now) || judging) {
        return;
    }
    var rows = rowsBefore(client, userId, now);
    if (!rows.length) {
        return;
    }
    var answers = rows.map(function (q) { return q.state.dataUpdatedAt; }); // the answers they had then
    judging = true;
    setTimeout(function () {
        judging = false;
        judgeHomeRows(client, rows, answers);
    }, USER_DATA_JUDGE_AFTER);
}

// Did Jellyfin leave the rows' answers valid? Marked stale (not here) or fetched anew since is Jellyfin handling it;
// still the same answer, not marked stale, is the bug. (Restored rows this fix marked stale aren't among them: they
// were marked stale as they were restored.) A row no longer in the cache (signing out, a language change: the
// cache cleared) tells nothing: its query, gone, keeps the answer it had.
function judgeHomeRows(client, rows, answers) {
    var cache = client.getQueryCache(), judged = [], kept = [];
    rows.forEach(function (q, i) {
        if (cachedNow(cache, q) !== q) {
            return;
        }
        judged.push(q);
        if (q.__wcfMark || (!q.state.isInvalidated && q.state.dataUpdatedAt === answers[i])) {
            kept.push(q);
        }
    });
    if (!judged.length) {
        return;
    }
    if (!kept.length) {
        evidence('home-rows', 'clean', 'Jellyfin marked the home rows stale after a watch-status change');
        return;
    }
    var names = kept.map(function (q) { return HOME_ROWS[q.queryKey[2]]; }).join(', ');
    if (bug('home-rows', 'a watch-status change left ' + names + ' cached')) {
        staleHomeRows(client, kept[0].queryKey[1], kept);
    }
}

// ------------------------------------------------------------------ home-rows: the hooks

function hookHomeRows(client) {
    onCacheEvent(client, function (event) {
        rowEvent(client, event);
    });
    if (repairing('home-rows')) {
        try {
            homeRowsOf(client).forEach(function (q) { // restored before the cache was found; one failing, the rest
                attempt('the home rows', staleRestored, [q]);
            });
        } catch (e) {
            hookFailed('the home rows', e); // they keep their answers
        }
    }
    onInvalidate(client, function (filters) {
        // Checking or watching: when Jellyfin marked each row stale (rowsBefore).
        var valid = fixing('home-rows') ? [] : homeRowsOf(client).filter(function (q) { return !q.state.isInvalidated; });
        return function () {
            var now = Date.now();
            valid.forEach(function (q) {
                if (q.state.isInvalidated) {
                    q.__wcfStaleAt = now;
                }
            });
            var key = filters && filters.queryKey;
            if (Array.isArray(key) && key.length === 3 && key[0] === 'User' && key[2] === 'Items') {
                var userId = key[1];
                var stale = function () {
                    var rows = validHomeRows(client, userId);
                    if (rows) {
                        staleHomeRows(client, userId, rows);
                    }
                };
                if (fixing('home-rows')) {
                    stale();
                } else if (repairing('home-rows')) {
                    // Checking: as when on, unless this is a watch-status change being judged (heard in the same
                    // message, before or after this): the judgement marks them if Jellyfin didn't.
                    setTimeout(function () {
                        if (!judging) {
                            stale();
                        }
                    }, 0);
                }
            }
        };
    });
    if (!fixing('home-rows')) {
        onUserDataChanged(function (userId, list, byId) {
            userDataChanged(client, userId, list, byId);
        });
    }
}

FIXES['home-rows'] = function () {
    withQueryClient(hookHomeRows);
};
