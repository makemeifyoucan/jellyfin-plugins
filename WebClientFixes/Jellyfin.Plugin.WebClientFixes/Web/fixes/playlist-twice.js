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
// an entry before it gets one of its own. The first keeps its id, so the entry playing stays the one it was, and a
// play reads its start's id only after setPlaylist (playbackmanager.js 2370-2372).
// What it leaves: a copy queued while Shuffle is on isn't in the order Jellyfin puts back when Shuffle goes off, as
// nothing queued then is (sortShuffledPlaylist, 70-77): turned off while that copy plays, the queue goes on from its
// first entry (before, from the other copy's place).
// The queue is playbackManager's, whichever player its entries play in: no player is called or changed.
// Checking: items put in the queue that repeat an id tell: entries left sharing one are the bug, none a clean pass.
// Watching (off): the bug is reported, and the fix, back on, gives the ids.
var playlistTwiceIds = 0;

// Of list, the entries that carry the PlaylistItemId of an entry before them. Not one object put in twice, which can
// hold one id only (jellyfin-web asks the server for the items it queues, so each entry is an object of its own).
function sharingEntries(list) {
    var seen = Object.create(null);
    return list.filter(function (item) {
        var id = item && item.PlaylistItemId;
        if (!id) {
            return false;
        }
        seen[id] = seen[id] || item;
        return seen[id] !== item;
    });
}

// Whether items about to go in the queue through its method name repeat an id (only checking asks).
function repeatsId(queue, name, items) {
    var held = name === 'setPlaylist' ? [] : queue.getPlaylist();
    return checking('playlist-twice') && Array.isArray(items) && sharingEntries(held.concat(items)).length > 0;
}

// After the queue took items (repeated: ones that repeated an id): its entries sharing one given their own (the
// bug), or none left noted (a clean pass).
function setApart(queue, repeated) {
    var sharing = sharingEntries(queue.getPlaylist());
    if (!sharing.length && repeated) {
        evidence('playlist-twice', 'clean', 'the queue gave an item put in twice an id for each');
    }
    if (sharing.length && bug('playlist-twice', 'the queue held one id for an item put in twice')) {
        sharing.forEach(function (item) {
            item.PlaylistItemId = 'wcfPlaylistItem' + playlistTwiceIds++;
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
                var what = 'the queue\'s ' + name, repeated = attempt(what, repeatsId, [queue, name, items]);
                var result = method.apply(this, arguments);
                attempt(what, setApart, [queue, repeated]);
                return result;
            };
        });
    });
}

FIXES['playlist-twice'] = function () {
    withPlaybackManager(hookPlaylistTwice);
};
