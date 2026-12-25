// ================================================================== fix: library-flash: jellyfin-web #8489
//
// Entering a library (or another of its tabs), its items show for a moment in Name order with the default filters,
// view mode and page (or with the settings of the library before), then jump to the sort and filters saved for it.
// LibraryProvider keeps the view's settings with usehooks-ts' useLocalStorage, keyed by the view (libraryView's
// localStorage name), which reads localStorage once in useState and again only in an effect when the key changes: the
// provider stays mounted from page to page, so its first render after the key changed still has the settings of the
// page before (from the home screen, 'movies - null': the defaults, by Name). That render asks the query cache for
// the view's items with those settings (getOptimisticResult builds the query), and where they are cached (the library
// was shown that way within the day: kept 24 h, across reloads) they show at once; the effect then reads the saved
// settings and the page renders again with them. Here, as LibraryProvider renders another view (onLibraryRender:
// its observer's getOptimisticResult, before the query is built) with the settings of the view shown until then and
// not the ones saved for the new view (only where some are saved: with none, Jellyfin's defaults apply), the cached
// query for them, where it has an answer, no observer and no fetch under way, is removed first: getOptimisticResult
// builds it again empty, so that render shows Jellyfin's spinner, as on a first visit, and its fetch is cancelled as
// the next render moves on (the query function takes the abort signal). Nothing else is dropped: an earlier sort or
// page of a view, asked for as you choose it (saved first), is found cached as before.
// Checking: a render into another view with those settings followed, within a second, by one with the saved ones is
// the bug (the cached answer is removed as when on: it would show before the judgement); a render into another view
// with its saved settings already, where the view before had others, a clean pass. A new observer (a reload, the
// provider mounting again after the dashboard) reads the saved settings at once and tells nothing.
// Watching (off): the cache is left as it is until that bug is seen.
var FLASH_FOLLOWS = 1000; // the saved settings follow the first render's within a render or two

// The settings saved for a view (its localStorage name), as useLocalStorage reads them; null for none, or unreadable
// (Jellyfin's defaults apply then).
function savedSettings(view) {
    try {
        var saved = JSON.parse(window.localStorage.getItem(view) || 'null');
        return saved && typeof saved === 'object' ? saved : null;
    } catch (e) {
        return null;
    }
}

// Whether two views' settings are alike: as JSON with their properties sorted (as the query cache hashes keys).
function sameSettings(a, b) {
    var json = function (s) {
        return JSON.stringify(s, function (k, v) {
            return v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort().reduce(function (o, p) {
                o[p] = v[p];
                return o;
            }, {}) : v;
        });
    };
    return json(a) === json(b);
}

// LibraryProvider rendering another library view (onLibraryRender). Into another view with the settings of the view
// before, not those saved for it (its first render after the key changed): the cached query for them dropped
// (repairing), and noted; then within FLASH_FOLLOWS to that view's saved settings: the bug. Into another view with
// its saved settings at once, where the view before had others: a clean pass.
function libraryFlashRender(cache, view, beforeView, observer, options) {
    var noted = observer.__wcfFlash, into = !!beforeView && beforeView.view !== view.view;
    observer.__wcfFlash = null;
    var saved = view.type && (into || noted) ? savedSettings(view.view) : null;
    if (!saved) {
        return; // the observer found, off the library pages, another sort or page of the view, or nothing saved
    }
    if (!into) {
        if (noted.view === view.view && Date.now() - noted.at <= FLASH_FOLLOWS && sameSettings(view.settings, saved)) {
            bug('library-flash', view.type + ': entered with the settings of the page before, then with its saved ones');
        }
    } else if (sameSettings(view.settings, saved)) {
        if (!sameSettings(beforeView.settings, saved)) {
            evidence('library-flash', 'clean', view.type + ': entered with its saved settings at once');
        }
    } else if (sameSettings(view.settings, beforeView.settings)) {
        observer.__wcfFlash = { view: view.view, at: Date.now() };
        var query = repairing('library-flash') ? cachedQuery(cache, options.queryHash, options.queryKey) : null;
        if (query && query.state.data !== undefined && query.state.fetchStatus === 'idle' && query.getObserversCount() === 0) {
            cache.remove(query);
            applied('library-flash', view.type + ': dropped the items cached with the settings of the page before, which would have shown first');
        }
    }
}

FIXES['library-flash'] = function () {
    withQueryClient(function (client) {
        var cache = client.getQueryCache();
        onLibraryRender(client, function (view, beforeView, observer, options) {
            libraryFlashRender(cache, view, beforeView, observer, options);
        });
    });
};
