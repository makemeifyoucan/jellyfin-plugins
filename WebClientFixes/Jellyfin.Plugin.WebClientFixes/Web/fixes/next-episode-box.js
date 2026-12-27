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
var outrosKnown = null; // { id, outros: [{ start, end }] }: the last answer's, for one media source

function askedForOutros(method, url) {
    var asked = method === 'GET' && SEGMENTS_URL.exec(url);
    if (!asked) {
        return null;
    }
    outrosKnown = null;
    return { id: idOf(asked[1]) };
}

// Copied: old-segments empties the list itself as the item stops, and may have parsed it already.
function noteOutros(noted, status, header, method, url, text) {
    var answer = status === 200 && text ? text() : null;
    answer = typeof answer === 'string' ? JSON.parse(answer) : answer;
    outrosKnown = {
        id: noted.id,
        outros: ((answer && answer.Items) || []).filter(function (segment) {
            return segment.Type === 'Outro' && segment.EndTicks - segment.StartTicks >= SHORTEST_PROMPT_TICKS;
        }).map(function (segment) {
            return { start: segment.StartTicks, end: segment.EndTicks };
        })
    };
}

// Whether the item playing has an outro still to come that will bring the box.
function outroBringsBox(pm, player) {
    var source = outrosKnown && queuedPlayer(player) ? pm.currentMediaSource(player) : null;
    if (!source || !source.HasSegments || idOf(source.Id) !== outrosKnown.id ||
        (userSetting(OUTRO_ACTION_KEY) || 'AskToSkip') !== 'AskToSkip') {
        return false;
    }
    var now = pm.currentTime(player) * 10000, end = pm.duration(player);
    return outrosKnown.outros.some(function (outro) {
        return outro.start > now && outro.end >= end;
    });
}

FIXES['next-episode-box'] = function () {
    onResponse(askedForOutros, noteOutros);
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
