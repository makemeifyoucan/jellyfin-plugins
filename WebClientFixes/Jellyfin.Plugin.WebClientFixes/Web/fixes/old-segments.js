// ================================================================== fix: old-segments: jellyfin-web PR 8588
//
// Every web client, with media segments on the server (intros, recaps and outros, from a plugin that finds them): as
// the next episode starts, the last one's Skip acts on it. The segment manager keeps the last item's segments until
// the new item's are answered (mediaSegmentManager.ts v12.4 26-36, 87-121), and takes an answer whichever item it is
// for. On a slow connection the new episode is meanwhile skipped to where the last one's intro ended, or shows its
// Skip button, for that place. Seen live on 12.4 with no plugin, the answer 1.5 s late. Fixed in Jellyfin's
// release-12.z: the segments are forgotten as an item stops, and a late answer dropped.
// Here the same: the manager is handed a list of ours for each answer (axios, which its request goes through, passes
// on an answer read already as it is), which is emptied as the item stops; one answered after that is empty at once.
// The button's timer (skipsegment.ts 104-107) ends with the item too, or it would hide the next one's button early.
// Not checked: whether Jellyfin forgets the list itself doesn't show. A plugin release retires it (FixedIn).
var SEGMENTS_URL = /\/MediaSegments\/[^/?]+(\?|$)/i;
var segmentLists = []; // the lists the manager was handed, or waits for, for the item playing: { items } each

// A request for an item's segments: its answer's list is kept, or handed over empty once its item has stopped.
function segmentsAsked(xhr, method, url) {
    if (method !== 'GET' || !SEGMENTS_URL.test(url)) {
        return;
    }
    var list = { items: null, over: false };
    segmentLists.push(list);
    xhr.addEventListener('load', function () { // before axios reads it, on loadend
        attempt('the media segments\' answer', segmentsAnswered, [xhr, list]);
    });
}

function segmentsAnswered(xhr, list) {
    if (xhr.status !== 200 || typeof xhr.responseText !== 'string') {
        return;
    }
    var answer = JSON.parse(xhr.responseText);
    if (!answer || !Array.isArray(answer.Items)) {
        return;
    }
    list.items = answer.Items;
    if (list.over) {
        forgetSegments(list);
    }
    Object.defineProperty(xhr, 'responseText', { configurable: true, value: answer });
}

function forgetSegments(list) {
    list.over = true;
    if (list.items && list.items.length) {
        list.items.length = 0;
        applied('old-segments', 'forgot an item\'s intro and other segments as it stopped, where jellyfin-web would have kept them into the next one');
    }
}

FIXES['old-segments'] = function () {
    onXhrOpen(segmentsAsked);
    withPlaybackManager(function (pm) {
        onPlaybackEvent(pm, 'playbackstop', function () {
            var lists = segmentLists, button = pm._skipSegment;
            segmentLists = [];
            lists.forEach(forgetSegments);
            if (button && typeof button.clearHideTimeout === 'function') {
                button.clearHideTimeout();
            }
        });
    });
};
