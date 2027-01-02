// ================================================================== fix: playlist-twice: jellyfin-web #8957
//
// Every web client: a playlist that holds a song or video twice, started from one of its rows, plays the second copy
// over and over, and nothing after it. The server gives a playlist's entry its item's id as PlaylistItemId
// (jellyfin-server v12.4 PlaylistsController.cs 559), so both copies carry one id; the queue keeps an id an entry
// comes with (jellyfin-web v12.4 playqueuemanager.js 4-9) and knows its place by the first entry with the id
// playing (11-19, 104), so from the second copy the next entry is the second copy again (getNextItemInfo, 228-262).
// Picking the second copy in the queue, moving it or taking it out goes to the first as well (3072-3083, 136-160).
// Seen live on 12.4 with no plugin. Jellyfin's pull request 8987 gives each entry put in the queue an id no other
// has; so does this.
// Here, once the queue's setPlaylist, queue or queueNext has taken its items, each entry that carries the id of
// another gets one of its own. The one held before, or else the first, keeps its id, so the entry playing stays the
// one it was, and a play reads its start's id only after setPlaylist (playbackmanager.js 2370-2372). The new id is the shared one and a
// number, so the same playlist played again gets the same ones: the order Shuffle goes back to can be an earlier
// play's (setPlaylist, 30-43, leaves it), and Jellyfin looks for the place in it by id.
// What it leaves: a copy queued while Shuffle is on isn't in the order Jellyfin puts back when Shuffle goes off, as
// nothing queued then is (sortShuffledPlaylist, 70-77): turned off while that copy plays, the queue goes on from its
// first entry (before, from the other copy's place).
// And the playlist's own Play button, its card's, Shuffle and Add to queue play such an item once: play asks for what is
// in the playlist as for any folder's (playbackmanager.js 1856-1860, GET Items?ParentId=), where the server answers an
// item once however often the playlist holds it. Seen live on 12.4 with no plugin. So that request goes where the
// playlist's page gets its rows (GET Playlists/{id}/Items, playlistViewer.js 6-16), as Feishin's do for a playlist it
// plays, with the same fields and limit; an answer for Shuffle is put in a random order here, and one longer than play
// asks for is left to the server's own random pick, each item once. Where that address refuses (a playlist that is a
// file in a library, seen by all but shared with nobody: PlaylistsController.cs 524-531), the request goes as it was.
// The queue is playbackManager's, whichever player its entries play in: no player is called or changed.
// Checking: items put in the queue that repeat an id tell: entries left sharing one are the bug, none a clean pass. And
// both requests are made for a playlist played: one holding an item twice tells, by whether Jellyfin's own has it twice.
// Watching (off): the bug is reported, and the fix, back on, gives the ids.

// Of list, the entries that carry the id (key: PlaylistItemId, if not given) of an entry before them. Not one object put in twice, which can
// hold one id only (jellyfin-web asks the server for the items it queues, so each entry is an object of its own).
function sharingEntries(list, key) {
    var seen = Object.create(null);
    return list.filter(function (item) {
        var id = item && item[key || 'PlaylistItemId'];
        if (!id) {
            return false;
        }
        seen[id] = seen[id] || item;
        return seen[id] !== item;
    });
}

// After the queue, holding held before, took items: its entries sharing an id told apart (the bug), or, where items
// repeated one, none left sharing noted (a clean pass). An entry it held keeps its id wherever the new ones went: a
// load under way is known by it (next-twice).
function setApart(queue, held, items) {
    var list = queue.getPlaylist();
    if (!sharingEntries(list).length) {
        if (checking('playlist-twice') && sharingEntries(held.concat(items)).length) {
            evidence('playlist-twice', 'clean', 'the queue gave an item put in twice an id for each');
        }
    } else if (bug('playlist-twice', 'the queue held one id for an item put in twice')) {
        var added = list.filter(function (item) { return held.indexOf(item) < 0; });
        var all = held.concat(added), sharing = sharingEntries(all), taken = Object.create(null);
        all.forEach(function (item) { taken[item.PlaylistItemId] = true; });
        sharing.forEach(function (item) {
            var n = 1;
            while (taken[item.PlaylistItemId + '-copy' + n]) { n++; }
            item.PlaylistItemId += '-copy' + n;
            taken[item.PlaylistItemId] = true;
        });
        applied('playlist-twice', 'gave ' + sharing.length + ' of the queue\'s entries an id of their own');
    }
}

function hookPlaylistTwice(pm) {
    var queue = pm._playQueueManager;
    if (!queue || typeof queue.getPlaylist !== 'function') {
        return;
    }
    ['setPlaylist', 'queue', 'queueNext'].forEach(function (name) {
        chainMethod(queue, name, function (method) {
            return function (items) {
                var held = name === 'setPlaylist' ? [] : queue.getPlaylist();
                var result = method.apply(this, arguments);
                attempt('the queue\'s ' + name, setApart, [queue, held, items]);
                return result;
            };
        });
    });
}

// Whether an ApiClient.getItems is play's for what is in a playlist. Every other folder's has Filters
// (mergePlaybackQueries, playbackmanager.js 172-181), a list of ids has no ParentId, and a page's own lists that say
// CollapseBoxSetItems: false are Recursive or name their types (itemsByName.js 405, moviesrecommended.js 66).
function playlistAsked(query) {
    return !!query && !!query.ParentId && query.CollapseBoxSetItems === false && query.EnableTotalRecordCount === false &&
        !query.Filters && !query.Recursive && !query.IncludeItemTypes;
}

// What the playlist holds, each copy of an item of its own, as an answer to that request (a promise): null for a longer
// one than asked for, with Shuffle.
function playlistItems(api, user, query) {
    var shuffle = randomSort(query);
    return api.getJSON(api.getUrl('Playlists/' + query.ParentId + '/Items', {
        UserId: user, Fields: query.Fields, Limit: query.Limit + (shuffle ? 1 : 0)
    })).then(function (result) {
        if (!shuffle) {
            return result;
        }
        return result.Items.length > query.Limit ? null : copyOf(result, { Items: shuffled(result.Items) });
    });
}

// That request (ask: as it was) sent where the playlist's page gets its rows.
function askPlaylist(api, user, query, ask) {
    var ours = playlistItems(api, user, query).catch(noop);
    if (fixing('playlist-twice')) {
        return ours.then(function (found) { // what it mends is counted as the queue takes the copies
            return found || ask();
        });
    }
    return Promise.all([ask(), ours]).then(function (answers) {
        var theirs = answers[0], found = answers[1];
        if (found && sharingEntries(found.Items, 'Id').length) {
            if (sharingEntries(theirs.Items, 'Id').length) {
                evidence('playlist-twice', 'clean', 'a playlist played came with the items it holds twice');
            } else if (bug('playlist-twice', 'a playlist played came with an item it holds twice only once')) {
                return found;
            }
        }
        return theirs;
    });
}

FIXES['playlist-twice'] = function () {
    withPlaybackManager(hookPlaylistTwice);
    whenSet('ApiClient', function (client) { // on its class: each server has an API client of its own
        chainMethod(Object.getPrototypeOf(client), 'getItems', function (getItems) {
            return function (user, query) {
                if (!playlistAsked(query) || !(repairing('playlist-twice') || watching('playlist-twice'))) {
                    return getItems.apply(this, arguments);
                }
                var self = this, args = arguments, ask = function () { return getItems.apply(self, args); };
                return attempt('ApiClient.getItems', askPlaylist, [self, user, query, ask]) || ask();
            };
        });
    });
};
