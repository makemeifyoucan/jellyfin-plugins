// ================================================================== fix: old-segments: jellyfin-web PR 8588
//
// Every web client, with media segments on the server (intros, recaps and outros, from a plugin that finds them): as
// the next episode starts, the last one's Skip acts on it. The segment manager keeps the last item's segments until
// the new item's are answered (mediaSegmentManager.ts v12.4 26-36, 87-121), and takes an answer whichever item it is
// for. On a slow connection the new episode is meanwhile skipped to where the last one's intro ended, or shows its
// Skip button, for that place. Seen live on 12.4 with no plugin, the answer 1.5 s late. Fixed in Jellyfin's
// release-12.z: the segments are forgotten as an item stops, and a late answer dropped.
// Here the same, from outside: the manager is handed a list of ours for each answer (axios, which its request goes
// through, passes on an answer read already as it is), emptied as the item stops; a request not answered by then is
// aborted, so its answer never comes.
// The button's timer (skipsegment.ts 104-107) ends with the item too, or it would hide the next one's button early.
// Not checked: whether Jellyfin forgets the list itself doesn't show. A plugin release retires it (FixedIn).
var SEGMENTS_URL = /\/MediaSegments\/[^/?]+(\?|$)/i;
var segmentsAsked = []; // the requests for the segments of the item playing: { xhr, items: the list handed over }

function askingSegments(xhr, method, url) {
    if (method !== 'GET' || !SEGMENTS_URL.test(url)) {
        return;
    }
    var asked = { xhr: xhr, items: null };
    segmentsAsked.push(asked);
    xhr.addEventListener('load', function () { // before axios reads it, on loadend
        attempt('the media segments\' answer', keepSegments, [asked]);
    });
}

function keepSegments(asked) {
    var answer = asked.xhr.status === 200 ? JSON.parse(asked.xhr.responseText) : null;
    if (answer && Array.isArray(answer.Items)) {
        asked.items = answer.Items;
        Object.defineProperty(asked.xhr, 'responseText', { configurable: true, value: answer });
    }
}

function forgetSegments(asked) {
    if (asked.xhr.readyState !== 4) { // not answered, nor failed
        asked.xhr.abort();
    } else if (asked.items && asked.items.length) {
        asked.items.length = 0;
    } else {
        return;
    }
    applied('old-segments', 'forgot an item\'s intro and other segments as it stopped, where jellyfin-web would have kept them into the next one');
}

FIXES['old-segments'] = function () {
    onXhrOpen(askingSegments);
    withPlaybackManager(function (pm) {
        onPlaybackEvent(pm, 'playbackstop', function () {
            var over = segmentsAsked, button = pm._skipSegment;
            segmentsAsked = [];
            over.forEach(forgetSegments);
            if (button && typeof button.clearHideTimeout === 'function') {
                button.clearHideTimeout();
            }
        });
    });
};
