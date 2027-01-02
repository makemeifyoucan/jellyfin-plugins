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
// item once however often the playlist holds it. Seen live on 12.4 with no plugin. So the playlist's rows are asked for
// too (GET Playlists/{id}/Items, as its page does, playlistViewer.js 6-16, and Feishin for a playlist it plays), and the
// copies they have put into Jellyfin's answer: in the rows' order, or for Shuffle in a random one. Not the rows in its
// place: they have missing episodes, and items of a library closed to the user (PlaylistsController.cs 541). Where they
// are refused (a playlist that is a file in a library, seen by all but shared with nobody: 524-531), the answer stays.
// Left alone: a play for another device's player, and a SyncPlay group, whose members fetch its items by their ids, each
// once (syncPlay/core/QueueCore.js), and would count past them.
// The queue is playbackManager's, whichever player its entries play in: no player is called or changed.
// Checking: items put in the queue that repeat an id tell: entries left sharing one are the bug, none a clean pass. So does
// a playlist played that holds an item twice, by whether Jellyfin's own answer has it twice.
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

// Jellyfin's own answer to that request (theirs), with the copies the playlist's rows have and it left out. Nothing else of
// the rows: Jellyfin leaves out what this user can't play (a missing episode, a library closed to them).
function withCopies(theirs, rows, query) {
    var items = Object.create(null), taken = Object.create(null);
    theirs.Items.forEach(function (item) { items[item.Id] = item; });
    var held = rows.filter(function (row) { return items[row.Id]; });
    if (!sharingEntries(held, 'Id').length) {
        return theirs;
    }
    if (sharingEntries(theirs.Items, 'Id').length) {
        evidence('playlist-twice', 'clean', 'a playlist played came with the items it holds twice');
        return theirs;
    }
    if (!bug('playlist-twice', 'a playlist played came with an item it holds twice only once')) {
        return theirs;
    }
    var all = held.map(function (row) {
        var item = taken[row.Id] ? copyOf(items[row.Id]) : items[row.Id]; // the queue keeps an id on each
        taken[row.Id] = true;
        return item;
    }).concat(theirs.Items.filter(function (item) { return !taken[item.Id]; })); // past the rows asked for
    applied('playlist-twice', 'played a playlist with the items it holds twice');
    return copyOf(theirs, { Items: (randomSort(query) ? shuffled(all) : all).slice(0, query.Limit) });
}

// That request (ask: as it was) and the one for the playlist's rows, at once: each row's id is all that is used, so nothing
// more is asked for. Shuffle's picks come from anywhere in the playlist.
function askPlaylist(api, user, query, ask) {
    var rows = api.getJSON(api.getUrl('Playlists/' + query.ParentId + '/Items', {
        UserId: user, EnableImages: false, EnableUserData: false, Limit: randomSort(query) ? undefined : query.Limit
    })).catch(noop);
    return Promise.all([ask(), rows]).then(function (answers) {
        return (answers[1] && attempt('ApiClient.getItems', withCopies, [answers[0], answers[1].Items, query])) || answers[0];
    });
}

FIXES['playlist-twice'] = function () {
    withPlaybackManager(hookPlaylistTwice);
    whenSet('ApiClient', function (client) { // on its class: each server has an API client of its own
        chainMethod(Object.getPrototypeOf(client), 'getItems', function (getItems) {
            return function (user, query) {
                if (!playlistAsked(query) || !(repairing('playlist-twice') || watching('playlist-twice')) || !foundPm || !playsHere(foundPm)) {
                    return getItems.apply(this, arguments);
                }
                var self = this, args = arguments, ask = function () { return getItems.apply(self, args); };
                return attempt('ApiClient.getItems', askPlaylist, [self, user, query, ask]) || ask();
            };
        });
    });
};
