// ================================================================== fix: old-segments: jellyfin-web PR 8588
//
// Every web client, with media segments on the server (intros, recaps and outros, from a plugin that finds them): as
// the next episode starts, the last one's Skip acts on it. The segment manager keeps the last item's segments until
// the new item's are answered (mediaSegmentManager.ts v12.4 26-36, 87-121), and takes an answer whichever item it is
// for. On a slow connection the new episode is meanwhile skipped to where the last one's intro ended, or shows its
// Skip button, for that place. Jellyfin's release-12.z forgets the segments as an item stops, and ignores a late answer.
// Here the same, from outside. axios, which the manager asks through, passes on a responseText that is an object
// already as it is: so the manager's list is one held here, and is emptied as the item stops, and as the next item's is
// asked for (an item passed over while it loads starts after its stop). A request not answered by then is aborted.
// Not checked: whether Jellyfin forgets the list itself doesn't show. A plugin release retires it (FixedIn).
var SEGMENTS_URL = /\/MediaSegments\/[^/?]+(\?|$)/i;
var segmentsAsked = []; // the requests for the segments of the item playing
var segmentsForgotten = false; // since the last such request

function askingSegments(xhr, method, url) {
    if (method !== 'GET' || !SEGMENTS_URL.test(url)) {
        return;
    }
    forgetSegments();
    if (segmentsForgotten) { // jellyfin-web would have gone by them until this one's answer
        segmentsForgotten = false;
        applied('old-segments', 'forgot the last item\'s intro and other segments as the next one started');
    }
    segmentsAsked.push(xhr);
    xhr.addEventListener('load', function () { // before axios reads it, on loadend
        attempt('the media segments\' answer', holdSegments, [xhr]);
    });
}

function holdSegments(xhr) {
    var answer = xhr.status === 200 ? JSON.parse(xhr.responseText) : null;
    if (answer && Array.isArray(answer.Items)) {
        Object.defineProperty(xhr, 'responseText', { configurable: true, value: answer });
    }
}

function forgetSegments() {
    segmentsAsked.splice(0).forEach(function (xhr) {
        if (xhr.readyState !== 4) {
            xhr.abort();
            segmentsForgotten = true;
        } else if (xhr.responseText.Items && xhr.responseText.Items.length) { // held
            xhr.responseText.Items.length = 0;
            segmentsForgotten = true;
        }
    });
}

FIXES['old-segments'] = function () {
    onXhrOpen(askingSegments);
    withPlaybackManager(function (pm) {
        onPlaybackEvent(pm, 'playbackstop', forgetSegments);
    });
};
