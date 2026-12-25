// ================================================================== fix: dashboard-pages: jellyfin-web #8190
//
// Dashboard: "Unexpected Application Error! r.map is not a function". The dashboard's menu lists plugin pages from
// GET /web/ConfigurationPages (PluginDrawerSection.tsx: pagesInfo?.map). When that answer isn't JSON (an empty body,
// or index.html from a reverse proxy that serves /web/ itself), axios hands back the text as it is
// (silentJSONParsing), and .map on text throws. react-query keeps the text in its IndexedDB cache
// (jellyfin-query-cache, up to a day), and the dashboard crashes on it before fetching again: broken until the cache
// is cleared. Here such an answer reads as an empty list (no plugin pages in the menu instead of a crash), and at
// start-up a saved non-list for ConfigurationPages is dropped from the cache before jellyfin-web restores it.
// While this fix is on, no such answer reaches the cache, so the cache is looked through once a week (and at the
// first page load after the fix was off, when answers went in as they came).
// No checks: an answer like that shows only that the situation came up, not what Jellyfin would do with it, and
// finding out would mean letting the dashboard crash. A plugin update retires it once Jellyfin has fixed it.
var PAGES_URL = /\/web\/ConfigurationPages(\?|$)/i;
var PAGES_SCAN_KEY = 'wcf-pages-scan', PAGES_SCAN_EVERY = 7 * 24 * 3600000; // localStorage: when the cache was looked through
var pagesGuarded = false; // whether the plugin page list's answers are read through this fix on this page

function jsonList(text) {
    try {
        return Array.isArray(JSON.parse(text));
    } catch (e) {
        return false;
    }
}

function whatCame(text) {
    if (!text) {
        return 'an empty answer';
    }
    return /^\s*</.test(text) ? 'a web page (a reverse proxy serving /web/ itself?)' : 'an answer that isn\'t JSON';
}

// Whether the plugin page list's answers are read through this fix from now on.
function hookPagesRequests() {
    var X = window.XMLHttpRequest, proto = X && X.prototype;
    if (!proto || typeof proto.open !== 'function' || !wrapGetter(proto, 'responseText', pagesText)) {
        return false;
    }
    onXhrOpen(function (xhr, method, url) {
        xhr.__wcfPages = method === 'GET' && PAGES_URL.test(url);
    });
    return true;
}

// A request's responseText: the plugin page list's, when it isn't a list, read as an empty one.
function pagesText(xhr, text) {
    if (xhr.__wcfPages && xhr.readyState === 4 && xhr.status >= 200 && xhr.status < 300 && !jsonList(text)) {
        if (!xhr.__wcfPagesSeen) {
            xhr.__wcfPagesSeen = true;
            applied('dashboard-pages', 'the plugin page list came back as ' + whatCame(text) + ' (HTTP ' + xhr.status + '): read as an empty list');
        }
        return '[]';
    }
    return text;
}

// Whether the saved cache is due a look: not looked through on this device since the fix was last off, or a week
// ago. Without storage, every page load (the look itself is harmless).
function pagesScanDue() {
    try {
        var last = Number(window.localStorage.getItem(PAGES_SCAN_KEY)), now = Date.now();
        return !(last > 0 && now >= last && now - last < PAGES_SCAN_EVERY);
    } catch (e) {
        return true;
    }
}

// at: when the cache was looked through; null: answers go into it unguarded, so it is due a look.
function notePagesScan(at) {
    try {
        if (at) {
            window.localStorage.setItem(PAGES_SCAN_KEY, String(at));
        } else {
            window.localStorage.removeItem(PAGES_SCAN_KEY);
        }
    } catch (e) { /* no storage: looked through at every page load */ }
}

// idb-keyval's default store, as jellyfin-web's query persister uses it (utils/query/queryClient.ts).
function dropSavedBadPages() {
    var idb, req;
    try {
        idb = window.indexedDB;
        req = idb && idb.open('keyval-store');
    } catch (e) {
        return;
    }
    if (!req) {
        return;
    }
    req.onupgradeneeded = function () {
        req.result.createObjectStore('keyval'); // nothing saved yet: set up as idb-keyval itself would
    };
    // failed: nothing to clean
    req.onerror = noop;
    req.onsuccess = function () {
        var db = req.result, tx;
        try {
            tx = db.transaction('keyval', 'readwrite'); // opened before jellyfin-web's: its read waits for this
        } catch (e) {
            db.close();
            return;
        }
        tx.oncomplete = tx.onabort = tx.onerror = function () { db.close(); };
        var store = tx.objectStore('keyval'), read = store.get('jellyfin-query-cache');
        read.onsuccess = function () {
            var saved = read.result, queries = saved && saved.clientState && saved.clientState.queries;
            if (pagesGuarded) {
                notePagesScan(Date.now()); // nothing unguarded goes in from now on: good for the week
            }
            if (!Array.isArray(queries)) {
                return;
            }
            var keep = queries.filter(function (q) {
                var data = q && q.state && q.state.data;
                return !(q && q.queryKey && q.queryKey[0] === 'ConfigurationPages' && data != null && !Array.isArray(data));
            });
            if (keep.length < queries.length) {
                saved.clientState.queries = keep;
                store.put(saved, 'jellyfin-query-cache');
                applied('dashboard-pages', 'dropped a saved plugin page list that wasn\'t a list, so the dashboard fetches it afresh');
            }
        };
    };
}

FIXES['dashboard-pages'] = function () {
    if (repairing('dashboard-pages')) {
        pagesGuarded = hookPagesRequests();
        if (!pagesGuarded || pagesScanDue()) {
            dropSavedBadPages(); // before jellyfin-web restores its cache
        }
    }
};
AFTER_START.push(function () {
    if (!pagesGuarded) {
        notePagesScan(null); // off: the plugin page list goes into the cache as it comes, so it's due a look
    }
});
