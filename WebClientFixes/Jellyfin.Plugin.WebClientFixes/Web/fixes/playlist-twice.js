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
// And the playlist's own Play button, its card's, Shuffle and Add to queue play such an item once: play asks for what
// is in the playlist as for any folder's (playbackmanager.js 1856-1860, GET Items?ParentId=), where the server answers
// an item once however often the playlist holds it. Seen live on 12.4 with no plugin. So what the playlist holds is
// asked for too (GET Playlists/{id}, its ItemIds: PlaylistsController.cs 163-183), and the copies put into Jellyfin's
// answer: in the playlist's order, or for Shuffle in a random one. Not the playlist's rows in its place (GET
// Playlists/{id}/Items, which its page shows, and Feishin plays): they have missing episodes, and items of a library
// closed to the user (541). Where the ids don't come, the answer stays; and so does Shuffle's with the 300 play asks
// for at most: which of them were to come twice can't be told.
// Left alone: a play for another device's player, and a SyncPlay group, whose members fetch its items by their ids, each
// once (syncPlay/core/QueueCore.js), and would count past them.
// The queue is playbackManager's, whichever player its entries play in: no player is called or changed.
// Checking: items put in the queue that repeat an id tell: entries left sharing one are the bug. So does a playlist
// played that holds an item twice, if Jellyfin's own answer has it once; but not where no copy is due among the 300
// play asks for, or Shuffle has 300 different ones. A Jellyfin can mend the one and not the other, so a clean pass is
// both right: an answer with the copies, and then a queue with an id for each.
// Watching (off): the bug is reported, and the fix, back on, gives the ids.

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

var playGaveCopies = false; // whether a playlist's Play has come with the copies from Jellyfin itself

// After the queue, holding held before, took items: its entries sharing an id told apart (the bug), or, where items
// repeated one and a playlist's Play has come with its copies, none left sharing noted (a clean pass). An entry it held
// keeps its id wherever the new ones went: a load under way is known by it (next-twice).
function setApart(queue, held, repeated) {
    var list = queue.getPlaylist();
    if (!sharingEntries(list).length) {
        if (playGaveCopies && repeated) {
            evidence('playlist-twice', 'clean', 'a playlist played came with the items it holds twice, and the queue gave them an id for each');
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
                // before they are in the queue, which can give an item its new id on the item itself
                var repeated = checking('playlist-twice') && sharingEntries(held.concat(items)).length > 0;
                var result = method.apply(this, arguments);
                attempt('the queue\'s ' + name, setApart, [queue, held, repeated]);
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

// Jellyfin's own answer to that request (theirs), with the copies it left out: held, the ids of all the playlist holds, tells
// them. What Jellyfin leaves out for this user stays out (a missing episode, an item of a library closed to them).
function withCopies(theirs, held, query) {
    var items = Object.create(null), met = Object.create(null);
    theirs.Items.forEach(function (item) { items[item.Id] = item; });
    var ids = Object.keys(items), all = held.filter(function (id) { return items[id] && (met[id] = true); });
    if (all.length === ids.length || Object.keys(met).length < ids.length) {
        return theirs; // nothing twice; or the playlist changed between the two
    }
    if (theirs.Items.length > ids.length) {
        playGaveCopies = true;
        return theirs;
    }
    var random = randomSort(query), most = query.Limit;
    if (!random && ids.join() === all.slice(0, most).join()) {
        return theirs; // no copy is due among as many as play asks for
    }
    if (!bug('playlist-twice', 'a playlist played came with an item it holds twice only once')) {
        return theirs;
    }
    applied('playlist-twice', 'played a playlist with the items it holds twice');
    return copyOf(theirs, {
        Items: (random ? shuffled(all) : all).slice(0, most).map(function (id) {
            return copyOf(items[id]); // an object each: the queue keeps an id on it
        })
    });
}

var PLAYLIST_WAITS = 2000; // for the playlist's ids, once Jellyfin's answer is there

// That request's answer, with the one for the playlist's ids: nothing but ids, so a playlist of thousands is a small answer
// too. They are waited for a little: the playlist plays without them. Asked for only then: what a play asks for in its own
// turn, server-wait holds until all of it is answered.
function askPlaylist(api, query, answer) {
    return answer.then(function (theirs) {
        if (randomSort(query) && theirs.Items.length >= query.Limit) {
            return theirs; // which of them were to come twice can't be told
        }
        var held = api.getJSON(api.getUrl('Playlists/' + query.ParentId)).catch(noop);
        var late = new Promise(function (resolve) { setTimeout(resolve, PLAYLIST_WAITS); });
        return Promise.race([held, late]).then(function (playlist) {
            return (playlist && attempt('ApiClient.getItems', withCopies, [theirs, playlist.ItemIds, query])) || theirs;
        });
    });
}

FIXES['playlist-twice'] = function () {
    withPlaybackManager(hookPlaylistTwice);
    whenSet('ApiClient', function (client) { // on its class: each server has an API client of its own
        chainMethod(Object.getPrototypeOf(client), 'getItems', function (getItems) {
            return function (user, query) {
                var answer = getItems.apply(this, arguments);
                if (!playlistAsked(query) || !(repairing('playlist-twice') || watching('playlist-twice')) || !foundPm || !playsHere(foundPm)) {
                    return answer;
                }
                return attempt('ApiClient.getItems', askPlaylist, [this, query, answer]) || answer;
            };
        });
    });
};
