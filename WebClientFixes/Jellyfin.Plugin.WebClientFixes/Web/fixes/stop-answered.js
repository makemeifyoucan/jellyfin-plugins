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
// a player's 'repeatmodechange' (3679-3682): that one needn't wait, where jellyfin-apiclient can hold a 'timeupdate' or
// a 'volumechange' back (10 s, 3 s), and it changes nothing on the page, which only reads the repeat mode again. While
// a progress report is on its way the client drops any other (jellyfin-apiclient 1.11.0, reportPlaybackProgress), and
// that one may have reached the server before the Stop was handled: what plays is then reported as that one is answered
// or fails.
// Only for Jellyfin's own players. Most Stops are answered before anything plays: nothing is sent.
// Not checked after an upgrade: the page isn't told what the session shows. Retired by a plugin release (FixedIn).
var REPORT_URL = /\/Sessions\/Playing\/(Stopped|Progress)(?:[?#]|$)/i;

function reportAfterStop(pm) {
    var player = currentPlayer(pm), stream = jellyfinPlayer(player) && player.streamInfo;
    if (stream && stream.started && !stream.ended) {
        window.Events.trigger(player, 'repeatmodechange');
        applied('stop-answered', 'reported what plays, as the server had only then handled the stop of what played before it');
    }
}

FIXES['stop-answered'] = function () {
    withPlaybackManager(function (pm) {
        var report = function () {
            reportAfterStop(pm);
        };
        var onItsWay = null; // the last progress report sent, until it settles
        onFetchResult(function (input, init, result) {
            var sent = init && init.method === 'POST' && REPORT_URL.exec(String((input && input.url) || input));
            if (sent && sent[1].toLowerCase() === 'progress') {
                onItsWay = result;
                var settled = function () {
                    onItsWay = onItsWay === result ? null : onItsWay;
                };
                result.then(settled, settled);
            } else if (sent) {
                result.then(function () {
                    if (onItsWay) {
                        var later = function () {
                            setTimeout(report, 0); // once the client has let go of the one that settled
                        };
                        onItsWay.then(later, later);
                    } else {
                        report();
                    }
                }, noop);
            }
        });
    });
};
