// ================================================================== fix: filtered-play: jellyfin-web #8505, #8834, #6955
//
// With a filter on, a library's Shuffle and Play All buttons call playbackManager.play({ items: <the page shown>,
// queryOptions: { ParentId: <the library>, <the filters>, SortBy } }) (jellyfin-web v12.4 ShuffleButton.tsx 46-53,
// PlayAllButton.tsx 54-63). play looks at the first item alone when that is a show, an album or a folder
// (playbackmanager.js 1852-1995): a show plays from its next unwatched episode, in order for Shuffle too, and no
// other show; an album's songs are asked for with the library's filters put on them (favourite albums, or two genres,
// joined by a comma where the server wants a pipe: nothing plays). A list page's Play and Shuffle (All shows in
// Favourites, or a filter on in a collection) hand play the items they fetched, no queryOptions (list.js 762-768,
// 793-799): the first show alone, too. Seen live on 12.4.
// And whatever the items, play has only the page shown (100 by default): the films, songs or shows on the other pages
// never play, and the page's own items lack the chapters and the scrubbing pictures play asks for (playbackmanager.js
// 152). Home videos' Videos tab does all this with no filter on. Seen live on 12.4.
// So the library is asked first for all the filters leave (wholeView), 300 at most as play asks for with no filter on.
// Then, of shows, albums and folders, play is handed what is in them: Shuffle a random mix, Play All each in the
// view's order, a show from its next unwatched episode. The filters chose the items, and aren't put on what is in
// them, but for Unplayed, which is as much about an episode or a song: with it on, what is played already is left
// out. For Play All each item's contents are asked for as Jellyfin does for an item played by itself
// (translateItemsForPlayback).
// They are fetched before play hears of the pick, which list-pick avoids: these take several requests, and play makes
// one. The fixes that count plays (next-stop, skipped-load, early-pause) wrap play later, so around this one: each
// sees one play, from the press on. The plays' numbers are given under this one (play-numbers.js, step 1): the play
// keeps the number of its press (keepPlayNumber), so that a Stop pressed while its queue is asked for comes after it.
// Another device's player is sent ids, in an address that holds some 200: of films, episodes and songs, Shuffle picks as
// many as the page has, from every page. The rest is left to Jellyfin there. So are photos and their albums (play has
// rules of its own for them), and a SyncPlay group. Not checked: these calls are the same once play copes.
var FILTERED_QUEUE = 300; // the most items queued, as play asks for at most for a folder (getItemsForPlayback, 150)
// The items whose contents are asked for at a time: a browser has six connections to a server, and what plays needs its own.
var FILTERED_AT_ONCE = 4;
var FILTERED_MIN = 10; // Shuffle: at least so many of an item's (up to 30 items make up a queue)
var SHOW_ASKED = 100; // the episodes Jellyfin asks for of a show played in order (2018)
var filteredPlays = 0; // plays asked for, theme media apart: one asked for later goes first

// Whether play opens an item: a folder, or an artist, which has no folder of its own if known from songs' tags alone
// (MusicArtist.cs v12.4 30-33).
function opens(item) {
    return item.IsFolder || item.Type === 'MusicArtist';
}

function photo(item) {
    return item.Type === 'PhotoAlbum' || item.MediaType === 'Photo';
}

// Whether a play is of a list, from the first, that can be asked about. Not of seasons: play goes on from the one
// picked by itself (2001).
function listPlay(pm, options) {
    var items = options && options.items;
    return Array.isArray(items) && !!items.length && !options.startIndex &&
        typeof pm.translateItemsForPlayback === 'function' && typeof pm.getItemsForPlayback === 'function' &&
        !items.some(function (i) { return i.Type === 'Season' || photo(i); });
}

// Whether such a play is of several items (or of a library's page of one, its filters with it), with one among them that play
// opens.
function opensFiltered(pm, options) {
    var q = options.queryOptions, items = options.items;
    return playsHere(pm) && (items.length > 1 || (!!q && Object.prototype.hasOwnProperty.call(q, 'ParentId'))) && items.some(opens);
}

// The filters for what is in the items shown: Unplayed if a library page has it on (getFiltersQuery, items.ts v12.4
// 152).
function insideFilters(options) {
    var q = options.queryOptions;
    return [].concat((q && q.filters) || []).indexOf('IsUnplayed') >= 0 ? 'IsNotFolder,IsUnplayed' : 'IsNotFolder';
}

// What is in an item shown: at most limit of its episodes or songs, in the order sortBy.
function askInside(pm, item, filters, sortBy, limit) {
    return pm.getItemsForPlayback(item.ServerId, { ParentId: item.Id, Filters: filters, Recursive: true, SortBy: sortBy, MediaTypes: 'Audio,Video', Limit: limit }).then(function (result) {
        return result.Items;
    });
}

// What is in it for Play All: what Jellyfin plays for the item by itself. A show's request takes no filters (1997-2022):
// its watched episodes are left out here, if they are to be. last: whether it is a show cut short.
function allOf(pm, item, filters) {
    var asked = { queryOptions: { Filters: filters } }, unplayed = filters !== 'IsNotFolder';
    return pm.translateItemsForPlayback([item], asked).then(function (list) {
        var cut = item.Type === 'Series' && list.length >= SHOW_ASKED;
        var rest = list.slice(asked.startIndex || 0).filter(function (i) { // from a show's first unwatched episode (2049)
            return !unplayed || !(i.UserData && i.UserData.Played);
        });
        // A watched episode among them: the show's first ones, not those from its next one on, as none comes after
        // its last watched one (NextUpService.cs v12.4 113-115, which leaves specials out: 97). So the unwatched
        // ones, wherever they are, specials last (they sort first).
        if (cut && unplayed && list.some(function (i) { return i.ParentIndexNumber !== 0 && i.UserData && i.UserData.Played; })) {
            return askInside(pm, item, filters, 'SortName', FILTERED_QUEUE).then(function (found) {
                var special = function (i) { return i.ParentIndexNumber === 0; };
                return found.filter(function (i) { return !special(i); }).concat(found.filter(special));
            });
        }
        rest.last = cut;
        return rest;
    });
}

// The queue for the items shown (a promise): each itself or what is in it, a few items at a time until the queue is
// full or wanted() says no more. An item the server doesn't answer for gives none, and one queued already (a film
// shown, and in a collection shown) isn't queued again.
function filteredQueue(pm, options, shown, shuffle, wanted) {
    var queue = [], queued = {}, next = 0, filters = insideFilters(options), limit = Math.max(FILTERED_MIN, Math.ceil(FILTERED_QUEUE / shown.length));
    var step = function () {
        var group = shown.slice(next, next += FILTERED_AT_ONCE);
        return Promise.all(group.map(function (item) {
            return !opens(item) ? [item] : (shuffle ? askInside(pm, item, filters, 'Random', limit) : allOf(pm, item, filters)).catch(function () { return []; });
        })).then(function (lists) {
            var full = lists.some(function (list) {
                queue = queue.concat(list.filter(function (i) { return !queued[i.Id]; }));
                list.forEach(function (i) { queued[i.Id] = true; });
                return list.last || queue.length >= FILTERED_QUEUE; // last: no other show before the rest of this one
            });
            return full || next >= shown.length || !wanted() ? queue.slice(0, FILTERED_QUEUE) : step();
        });
    };
    return step();
}

// ---- What the library holds past the page shown
//
// The buttons hand over the very list of the answer the library page shows (LibraryToolbar.tsx v12.4 66 and 190-214),
// and that answer's query has in its key what the page asked with: the view, its kinds, the letter, the page.
var FILTERED_BY_ID = 100; // the items asked for by their ids, which go in the address
var FILTERS_PIPED = ['genres', 'tags', 'officialRatings']; // a pipe between these (ItemsController.cs v12.4 222-224)
var filteredViews = null; // the query cache, once found

function collection(item) {
    return item.Type === 'BoxSet';
}

// Whether an item can be in the queue: no photo, nor an episode with no file (missing, or not aired yet).
function queueable(item) {
    return !photo(item) && item.LocationType !== 'Virtual';
}

// The library view (libraryView) a list play was handed the list of. Null for any other play, for those left alone, and
// where the page has all there is and only what is in its shows or albums to ask for (of films grouped into
// collections, there are the films to ask for: ungrouped).
function viewHandedOver(pm, options) {
    var items = options.items;
    if (!filteredViews || !options.queryOptions || pm.syncPlayEnabled ||
        !(playsHere(pm) || (shufflePressed(options) && !items.some(opens)))) {
        return null;
    }
    var query = filteredViews.getQueryCache().findAll({ queryKey: ['User'] }).filter(function (q) {
        return q.state.data && q.state.data.Items === items && libraryView(q.queryKey);
    })[0];
    var all = query && query.state.data.TotalRecordCount === items.length;
    if (!query || (all && items.every(opens) && !items.some(collection))) {
        return null;
    }
    return libraryView(query.queryKey);
}

// Whether Shuffle picks among the films themselves where the server groups them into collections: the filters are on
// them, and a collection is opened whole. Not with a letter on, which is on the collection's name; but another device
// is sent no collection.
function ungrouped(view, here) {
    return !view.settings.Alphabet || !here;
}

// The view's items that can be queued: the page's own request (useFetchItems.ts v12.4 296-353), the filters and the
// order as the button handed them over, with what play asks for (playbackmanager.js 152). In the view's order they are
// those from the page shown on; by Random, any of the view's. here: whether it plays on this device.
function askView(options, view, limit, here) {
    var q = options.queryOptions, letter = view.settings.Alphabet;
    var query = copyOf(q, {
        userId: signedInUser(),
        ParentId: view.parent,
        Recursive: view.type !== 'folders',
        IncludeItemTypes: view.kinds,
        NameLessThan: letter === '#' ? 'A' : undefined, // getAlphaPickerQuery, items.ts v12.4
        NameStartsWith: letter === '#' ? undefined : letter,
        StartIndex: view.settings.StartIndex,
        Limit: limit,
        Fields: 'Chapters,MediaSources,Trickplay',
        EnableTotalRecordCount: false
    });
    FILTERS_PIPED.forEach(function (name) {
        query[name] = q[name] && q[name].join('|');
    });
    if (randomSort(q)) { // no page to go on from, nor its items to match
        query.StartIndex = 0;
        // Photos would only take places from what is played.
        query.IncludeItemTypes = view.kinds.filter(function (kind) { return !/^Photo/.test(kind); });
        if (ungrouped(view, here)) {
            query.CollapseBoxSetItems = false;
        }
    }
    // Not through getItemsForPlayback, which would answer with items the page doesn't show: its address ignores the
    // language filters (GetItemsByUserIdLegacy, ItemsController.cs v12.4 725-897), it leaves out missing episodes even
    // when they are what is filtered for, and it never groups films into collections, a server's setting.
    // ApiClient.getItems without a user asks at the page's address; it drops what is null or undefined and puts commas
    // in a list.
    return window.ApiClient.getItems(null, query).then(function (result) {
        return result.Items.filter(queueable);
    });
}

// The items of a then those of b, each once.
function joined(a, b) {
    var seen = {};
    return a.concat(b).filter(function (i) {
        var first = !seen[i.Id];
        seen[i.Id] = true;
        return first;
    });
}

// The items of the page shown, the first of them (FILTERED_BY_ID) with what play asks for.
function pageDetailed(pm, shown) {
    var asked = shown.slice(0, FILTERED_BY_ID).map(function (i) { return i.Id; }).join(',');
    return pm.getItemsForPlayback(shown[0].ServerId, { Ids: asked }).then(function (result) {
        var by = {};
        result.Items.forEach(function (i) { by[i.Id] = i; });
        return shown.map(function (i) { return by[i.Id] || i; });
    });
}

// What a view has to play (a promise): for Shuffle any of it, for Play All from the page shown on; where the view is
// by Random, the page as shown, then others. At most FILTERED_QUEUE, but never fewer than the page shows (its size is
// the user's setting, none included). Only what can be queued, of the page as of the answer. The page itself when the
// server doesn't answer, or when Play All's answer doesn't begin where the page does (something added or watched since
// the page was shown moves what comes after it).
// here: whether it plays on this device.
function wholeView(pm, options, view, shuffle, here) {
    var shown = options.items, playable = shown.filter(queueable), mixed = randomSort(options.queryOptions) && !shuffle && !!playable.length;
    var limit = here ? FILTERED_QUEUE : Math.min(FILTERED_QUEUE, shown.length);
    return Promise.resolve().then(function () {
        return Promise.all([askView(options, view, limit, here), mixed ? pageDetailed(pm, playable) : null]);
    }).then(function (answers) {
        var found = answers[0];
        if (!found.length) {
            return shown;
        }
        if (mixed) {
            return joined(answers[1], found).slice(0, Math.max(limit, shown.length));
        }
        if (!shuffle && playable.length && found[0].Id !== playable[0].Id) {
            return shown;
        }
        if (shown.length <= limit) {
            return found;
        }
        var rest = playable.filter(function (i) {
            return !(shuffle && ungrouped(view, here) && collection(i));
        });
        return joined(found, shuffle ? shuffled(rest) : rest).slice(0, shown.length);
    }).catch(function () { return shown; });
}

// ---- The plays

// A play held while its queue is asked for; view: the library view it is of, if it is one's.
function playFiltered(pm, play, self, args, view) {
    var options = args[0], turn = filteredPlays, wanted = function () { return turn === filteredPlays; };
    var n = keepPlayNumber(); // this press's: a Stop while the queue is asked for is after it (next-stop)
    var shuffle = shufflePressed(options), here = playsHere(pm), opened = false;
    // Jellyfin's spinner, as play shows it (2128-2130): hidden as the item plays.
    var spinner = function (name) {
        if (options.fullscreen !== false) {
            attempt('playbackManager.play', function () { window.Dashboard[name](); }, []);
        }
    };
    // While the server is away the play waits for it, as play's own requests do: with this one of its turn (server-wait).
    // First, though it takes a moment: what follows makes do with what is answered (its catches).
    var there = playMade ? window.fetch(window.ApiClient.getUrl(SERVER_THERE)) : Promise.resolve();
    spinner('showLoadingMsg');
    return there.then(function () {
        return view ? wholeView(pm, options, view, shuffle, here) : options.items;
    }).then(function (found) {
        opened = found.some(opens);
        if (opened && !here) {
            return options.items; // shows on another device: Jellyfin's
        }
        return opened && wanted() ? filteredQueue(pm, options, shuffle ? shuffled(found) : found, shuffle, wanted) : found;
    }).then(function (queue) {
        // Whatever follows, a spinner shown here isn't left on once another device's player is the current one: its
        // plays show none, and hide none (2118-2125). A play here hides it as its item plays.
        if (!playsHere(pm)) {
            spinner('hideLoadingMsg');
        }
        if (!wanted()) {
            // Another play came meanwhile. A queue entry picked doesn't count: this play replaces it, as any play
            // Jellyfin still fetches items for does.
            return undefined;
        }
        return withPlayNumber(n, function () {
            // Nothing found but what was handed over, or another device picked meanwhile: as Jellyfin has it.
            if (!queue.length || queue === options.items || playsHere(pm) !== here) {
                return play.apply(self, args);
            }
            // No startIndex added (none, or 0, as it came): to DogEar a play naming one is a pick in a list. One
            // episode alone goes on with its show's next ones, as any episode played by itself (2056).
            applied('filtered-play', (shuffle ? 'shuffled ' : 'played ') + queue.length + ' items, ' + options.items.length + ' shown');
            // Films, episodes and songs go on with the call's query: play leaves them as they are, and shuffle-order
            // judges the call by it.
            return play.call(self, copyOf(options, opened ? { items: shuffle ? shuffled(queue) : queue, queryOptions: undefined } : { items: queue }));
        });
    });
}

function hookFilteredPlays(pm) {
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            if (!themePlay(options)) {
                filteredPlays++;
            }
            var list = attempt('playbackManager.play', listPlay, [pm, options]);
            var view = list && attempt('playbackManager.play', viewHandedOver, [pm, options]);
            if (!view && !(list && attempt('playbackManager.play', opensFiltered, [pm, options]))) {
                return play.apply(this, arguments);
            }
            return playFiltered(pm, play, this, arguments, view);
        };
    }, '__wcfFilteredPlay');
}

FIXES['filtered-play'] = function () {
    withQueryClient(function (client) {
        filteredViews = client;
    });
    withPlaybackManager(hookFilteredPlays);
};
