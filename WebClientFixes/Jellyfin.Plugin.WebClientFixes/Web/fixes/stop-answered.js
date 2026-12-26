// ================================================================== fix: stop-answered: not reported
//
// Every web client: a transcoded song picked again while it plays, or played again by Repeat One, plays, but the
// dashboard and other devices show nothing playing for up to 10 s. The server ends the first play's transcode before it
// handles its Stop, which takes 1.5 s (PlaystateController.cs v12.4 254-258, TranscodeManager.cs 240-258). By then it
// has the new play's Start, and the Stop clears what the session shows (SessionManager.cs 1137), until the next progress
// report: jellyfin-web's 10 s timer (playbackmanager.js v12.4 3348-3352), or a pause. For the next item of any app the
// server puts it back itself (late-stop, Web/LateStop.cs). It can't tell two plays of one item apart by their reports,
// and leaves a few rare orders of requests to the next report too.
// Here the Stop's answer says that the server has handled it: what plays by then is reported at once, and the server
// handles that report after the Stop, whatever the Stop cleared. The report is playbackManager's own, sent as it hears
// a player's 'repeatmodechange' (3679-3682): of those that jellyfin-apiclient sends without waiting (a 'timeupdate'
// waits out the 10 s, a 'volumechange' 3 s), the one that changes nothing on the page (the bar shows the repeat mode it
// reads again).
// Only for Jellyfin's own players. A Stop answered with nothing playing sends nothing, as most are: only a transcode
// holds up its answer.
// Not checked after an upgrade: the page isn't told what the session shows. Retired by a plugin release (FixedIn).
var STOP_URL = /\/Sessions\/Playing\/Stopped(?:[?#]|$)/i;

function reportAfterStop(pm) {
    var player = currentPlayer(pm), stream = jellyfinPlayer(player) && player.streamInfo;
    if (stream && stream.started && !stream.ended) {
        window.Events.trigger(player, 'repeatmodechange');
        applied('stop-answered', 'reported what plays, as the server had only then handled the stop of what played before it');
    }
}

FIXES['stop-answered'] = function () {
    withPlaybackManager(function (pm) {
        onResponse(function (method, url) {
            return method === 'POST' && STOP_URL.test(url);
        }, function () {
            reportAfterStop(pm);
        });
    });
};
