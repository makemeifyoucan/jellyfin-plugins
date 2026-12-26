// ================================================================== fix: filtered-play: jellyfin-web #8505, #8834, #6955
//
// With a filter on, a library's Shuffle and Play All buttons call playbackManager.play({ items: <the page shown>,
// queryOptions: { ParentId: <the library>, <the filters>, SortBy } }) (jellyfin-web v12.4 ShuffleButton.tsx 46-53,
// PlayAllButton.tsx 54-63). play looks at the first item alone when that is a show, an album or a folder
// (playbackmanager.js 1852-1995): a show plays from its next unwatched episode, in order for Shuffle too, and no
// other show; an album's songs are asked for with the library's filters put on them (favourite albums, or two genres,
// joined by a comma where the server wants a pipe: nothing plays). Seen live on 12.4.
// Here play is handed what is in the items shown: Shuffle a random mix, Play All each in the order shown, a show from
// its next unwatched episode. The filters chose the items, and aren't put on what is in them. Each item's contents
// are asked for as Jellyfin does for an item played by itself (playbackManager.translateItemsForPlayback).
// Left alone: photos and their albums (play's own rules for them), another device's player and a SyncPlay group (the
// ids go to the server in the address, too long with these). Not checked: these calls are the same once play copes.
var FILTERED_QUEUE = 300; // the most items queued, as play asks for at most for a folder (getItemsForPlayback, 150)
var FILTERED_AT_ONCE = 6; // the items whose contents are asked for at a time
var FILTERED_MIN = 10; // Shuffle: at least so many of an item's (up to 30 items make up a queue)
var SHOW_ASKED = 100; // the episodes Jellyfin asks for of a show played in order (2018)
var filteredPlays = 0; // plays asked for, theme media apart: one asked for later goes first

// Whether a play is one of those buttons', of a page with something in it that play opens.
function opensFiltered(pm, options) {
    var q = options && options.queryOptions, items = options && options.items, player = currentPlayer(pm);
    if (!q || !Object.prototype.hasOwnProperty.call(q, 'ParentId') || !Array.isArray(items) ||
        typeof pm.translateItemsForPlayback !== 'function' || pm.syncPlayEnabled || (player && !player.isLocalPlayer)) {
        return false;
    }
    return items.some(function (i) { return i.IsFolder; }) && !items.some(function (i) { return i.Type === 'PhotoAlbum' || i.MediaType === 'Photo'; });
}

// What an item shown gives the queue (a promise): itself, or what is in it. None if the server doesn't say.
function contentsOf(pm, item, shuffle, limit) {
    if (!item.IsFolder) {
        return Promise.resolve([item]);
    }
    var asked = { shuffle: shuffle, queryOptions: { Limit: limit } };
    // Shuffle: a show as any folder, whose Limit counts (a show's own request asks for 100 episodes: 2018).
    return pm.translateItemsForPlayback([shuffle ? copyOf(item, { Type: 'Folder' }) : item], asked).then(function (list) {
        return list.slice(asked.startIndex || 0); // a show's first unwatched episode (2049)
    }).catch(function () {
        return [];
    });
}

// The queue for the items shown (a promise): their contents, a few items at a time until it is full.
function filteredQueue(pm, shown, shuffle) {
    var queue = [], next = 0, full = false;
    var limit = shuffle ? Math.max(FILTERED_MIN, Math.ceil(FILTERED_QUEUE / shown.length)) : FILTERED_QUEUE;
    var step = function () {
        var group = shown.slice(next, next + FILTERED_AT_ONCE);
        next += FILTERED_AT_ONCE;
        return Promise.all(group.map(function (item) {
            return contentsOf(pm, item, shuffle, limit);
        })).then(function (lists) {
            lists.forEach(function (list, i) {
                if (!full) {
                    queue = queue.concat(list);
                    // In order, a show cut short ends the queue: no other show before the rest of it.
                    full = queue.length >= FILTERED_QUEUE || (!shuffle && group[i].Type === 'Series' && list.length >= SHOW_ASKED);
                }
            });
            return full || next >= shown.length ? queue.slice(0, FILTERED_QUEUE) : step();
        });
    };
    return step();
}

function hookFilteredPlays(pm) {
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            var self = this, args = arguments, turn = themePlay(options) ? filteredPlays : ++filteredPlays;
            if (!attempt('playbackManager.play', opensFiltered, [pm, options])) {
                return play.apply(this, arguments);
            }
            var shuffle = shufflePressed(options), shown = shuffle ? shuffled(options.items) : options.items;
            attempt('playbackManager.play', function () {
                window.Dashboard.showLoadingMsg(); // as play does; hidden as the item plays
            }, []);
            return filteredQueue(pm, shown, shuffle).then(function (queue) {
                if (turn !== filteredPlays) {
                    return undefined; // something else picked meanwhile
                }
                if (!queue.length) {
                    return play.apply(self, args);
                }
                applied('filtered-play', (shuffle ? 'shuffled ' : 'played ') + queue.length + ' items of the ' + shown.length + ' shown');
                return play.call(self, copyOf(options, { items: shuffle ? shuffled(queue) : queue, startIndex: 0, queryOptions: undefined }));
            });
        };
    }, '__wcfFilteredPlay');
}

FIXES['filtered-play'] = function () {
    withPlaybackManager(hookFilteredPlays);
};
