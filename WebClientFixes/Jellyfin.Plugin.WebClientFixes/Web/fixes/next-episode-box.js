// ================================================================== fix: next-episode-box: jellyfin-web #8977
//
// Every web client, with outros marked on the server (by a plugin that finds them): an episode with a short outro gets
// the "Next episode playing in…" box before the outro, over the end of the story. The video page shows the box at the
// outro (onPromptSkip, playback/video/index.js v12.4 649-658), but also at a fixed 30, 35 or 40 s before the end,
// whatever outro is known (showComingUpNextIfNeeded, 660-675), and the first of the two wins.
// Here the timed box waits for the outro. The page asks playbackManager.nextItem for the box's episode, and nothing
// else in jellyfin-web asks it; refused, it shows no box, doesn't try the timed one again for that item, and still
// shows the box at the outro (683-701). So the refusal is given only where the outro will bring the box, by
// jellyfin-web's own conditions: an outro that runs to the item's end (653) and lasts 3 s or more
// (mediaSegmentManager.ts v12.4 59-67), with outros set to Ask to skip. Set to Skip or to nothing, no box comes at the
// outro, so the timed one stays, as in Jellyfin's own fix under way (jellyfin-web PR 8983).
// Not checked: a box first asked for in the outro may be a Jellyfin that waits for it, or a seek past the timed one.
var OUTRO_ACTION_KEY = '-segmentTypeAction__Outro'; // the end of userSettings' '<user id>-segmentTypeAction__Outro'
var SHORTEST_PROMPT_TICKS = 3 * 10000000; // jellyfin-web prompts for no shorter segment
var segmentsKnown = null; // { id, segments }: the last answer's, for the media source with that id

function askedForSegments(method, url) {
    var asked = method === 'GET' && SEGMENTS_URL.exec(url);
    if (!asked) {
        return null;
    }
    segmentsKnown = null;
    return idOf(asked[1]);
}

// A list of its own: old-segments empties the answer's as the item stops, and may have parsed it already.
function noteSegments(id, status, header, method, url, text) {
    if (status !== 200 || !text) {
        return;
    }
    var answer = text();
    answer = typeof answer === 'string' ? JSON.parse(answer) : answer;
    segmentsKnown = {
        id: id,
        segments: (answer.Items || []).slice()
    };
}

// Whether the item playing has an outro still to come that will bring the box: the first that runs to the item's end,
// with no other segment running where it starts. jellyfin-web stays on the segment it is in (mediaSegments.ts v12.4
// 25-29), so another one there would hide the outro, or bring the box already. The server sends them by their start.
function outroBringsBox(pm, player) {
    var source = segmentsKnown && queuedPlayer(player) ? pm.currentMediaSource(player) : null;
    if (!source || !source.HasSegments || idOf(source.Id) !== segmentsKnown.id ||
        (userSetting(OUTRO_ACTION_KEY) || 'AskToSkip') !== 'AskToSkip') {
        return false;
    }
    var end = pm.duration(player);
    var bringsBox = function (segment) {
        return segment.Type === 'Outro' && segment.EndTicks >= end &&
            segment.EndTicks - segment.StartTicks >= SHORTEST_PROMPT_TICKS;
    };
    var outro = segmentsKnown.segments.filter(bringsBox)[0];
    return !!outro && outro.StartTicks > pm.currentTime(player) * 10000 &&
        !segmentsKnown.segments.some(function (segment) {
            return !bringsBox(segment) && segment.StartTicks <= outro.StartTicks && segment.EndTicks > outro.StartTicks;
        });
}

FIXES['next-episode-box'] = function () {
    onResponse(askedForSegments, noteSegments);
    withPlaybackManager(function (pm) {
        chainMethod(pm, 'nextItem', function (method) {
            return function (player) {
                if (attempt('the next-episode box', outroBringsBox, [pm, player || currentPlayer(pm)])) {
                    applied('next-episode-box', 'kept the next-episode box back until the outro');
                    return Promise.reject(); // as jellyfin-web answers with nothing queued
                }
                return method.apply(this, arguments);
            };
        });
    });
};
