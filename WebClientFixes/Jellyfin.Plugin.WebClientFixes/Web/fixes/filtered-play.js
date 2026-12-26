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
// Here play is handed what is in the items shown: Shuffle a random mix, Play All each in the order shown, a show from
// its next unwatched episode. The filters chose the items, and aren't put on what is in them, but for Unplayed, which
// is as much about an episode or a song: with it on, what is played already is left out. For Play All each
// item's contents are asked for as Jellyfin does for an item played by itself (translateItemsForPlayback).
// They are fetched before play hears of the pick, which list-pick avoids: these take several requests, and play makes
// one. The fixes that count plays (next-stop, skipped-load, early-pause) wrap play later, so around this one: each
// sees one play, from the press on. The plays' numbers are given under this one (play-numbers.js, step 1): the play
// keeps the number of its press (keepPlayNumber), so that a Stop pressed while its queue is asked for comes after it.
// Left alone: photos and their albums (play's own rules for them), another device's player and a SyncPlay group (the
// ids go to the server in the address, too long with these). Not checked: these calls are the same once play copes.
var FILTERED_QUEUE = 300; // the most items queued, as play asks for at most for a folder (getItemsForPlayback, 150)
var FILTERED_AT_ONCE = 6; // the items whose contents are asked for at a time
var FILTERED_MIN = 10; // Shuffle: at least so many of an item's (up to 30 items make up a queue)
var SHOW_ASKED = 100; // the episodes Jellyfin asks for of a show played in order (2018)
var filteredPlays = 0; // plays asked for, theme media apart: one asked for later goes first

// Whether play opens an item: a folder, or an artist, which has no folder of its own if known from songs' tags alone
// (MusicArtist.cs v12.4 30-33).
function opens(item) {
    return item.IsFolder || item.Type === 'MusicArtist';
}

// Whether a play is of several items (or of a library's page of one, its filters with it) from the first, with one
// among them that play opens. Not of seasons: play goes on from the one picked by itself (2001).
function opensFiltered(pm, options) {
    var q = options && options.queryOptions, items = options && options.items;
    if (!Array.isArray(items) || options.startIndex || !playsHere(pm) ||
        !(items.length > 1 || (q && Object.prototype.hasOwnProperty.call(q, 'ParentId'))) ||
        typeof pm.translateItemsForPlayback !== 'function' || typeof pm.getItemsForPlayback !== 'function') {
        return false;
    }
    return items.some(opens) && !items.some(function (i) {
        return i.Type === 'Season' || i.Type === 'PhotoAlbum' || i.MediaType === 'Photo';
    });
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

function hookFilteredPlays(pm) {
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            if (!themePlay(options)) {
                filteredPlays++;
            }
            if (!attempt('playbackManager.play', opensFiltered, [pm, options])) {
                return play.apply(this, arguments);
            }
            var self = this, args = arguments, turn = filteredPlays, wanted = function () { return turn === filteredPlays; };
            var n = keepPlayNumber(); // this press's: a Stop while the queue is asked for is after it (next-stop)
            var shuffle = shufflePressed(options), shown = shuffle ? shuffled(options.items) : options.items;
            // Jellyfin's spinner, as play shows it (2128-2130): hidden as the item plays.
            var spinner = function (name) {
                if (options.fullscreen !== false) {
                    attempt('playbackManager.play', function () { window.Dashboard[name](); }, []);
                }
            };
            spinner('showLoadingMsg');
            return filteredQueue(pm, options, shown, shuffle, wanted).then(function (queue) {
                // Whatever follows, a spinner shown here isn't left on once another device's player is the current one:
                // its plays show none, and hide none (2118-2125). A play here hides it as its item plays.
                if (!playsHere(pm)) {
                    spinner('hideLoadingMsg');
                }
                if (!wanted()) {
                    // Another play came meanwhile. A queue entry picked doesn't count: this play replaces it, as any
                    // play Jellyfin still fetches items for does.
                    return undefined;
                }
                return withPlayNumber(n, function () {
                    if (!queue.length || !playsHere(pm)) { // nothing found, or another device picked meanwhile: as Jellyfin has it
                        return play.apply(self, args);
                    }
                    // No startIndex added (none, or 0, as it came: opensFiltered): to DogEar a play naming one is a pick in a list.
                    // One episode alone goes on with its show's next ones, as any episode played by itself (2056).
                    applied('filtered-play', (shuffle ? 'shuffled ' : 'played ') + queue.length + ' items of the ' + shown.length + ' shown');
                    return play.call(self, copyOf(options, { items: shuffle ? shuffled(queue) : queue, queryOptions: undefined }));
                });
            });
        };
    }, '__wcfFilteredPlay');
}

FIXES['filtered-play'] = function () {
    withPlaybackManager(hookFilteredPlays);
};
