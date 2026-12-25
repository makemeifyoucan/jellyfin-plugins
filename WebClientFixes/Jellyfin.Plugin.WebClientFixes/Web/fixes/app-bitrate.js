// ================================================================== fix: app-bitrate: jellyfin-android #2227
//
// Android app, with its own video player (the default): with quality on Auto, videos are often converted down to
// about 1 Mbps, or look poor, though the connection could carry far more. The app's player is handed a bitrate for
// each network (ExoPlayerPlugin.js play: appSettings.maxStreamingBitrate(true/false, 'Video')), and uses the one for
// the network the server says it is on. With Auto, jellyfin-web saves a bitrate only for the network it believes it
// is on, the one its bitrate detection ran for; for the other, never saved, maxStreamingBitrate falls back to
// 1,500,000 (appSettings.js), and the app takes that as a hard limit. jellyfin-web believes otherwise when it
// started at home and the phone has left since (it keeps the server's first answer), or the two reach the server by
// different addresses. Here, while the app's player is handed its bitrates, a network on Auto with nothing saved
// gets what the app's player used for Auto before it read the web client's setting (jellyfin-android 2.7.2): no
// limit of the web client's, which leaves the 120 Mbps of the app's own device profile (DeviceProfileBuilder.kt
// MAX_STREAMING_BITRATE), under the server's own limits. Not jellyfin-web's detection for the other network: that
// one measured another link (at home, the Wi-Fi; jellyfin-web keeps it for an hour), and at home it is lifted to at
// least 140 Mbps, so it says nothing about this one. A bitrate chosen in the settings, or one saved for that
// network, is left alone, and nothing is saved.
// Checking: the app's player asking for the bitrate of a network on Auto with nothing saved is the situation; the
// answer 1,500,000 is the bug, any other is a clean pass (Jellyfin answered something else itself). Watching (off):
// the 1.5 Mbps answer is reported, and from then on replaced.
var AUTO_FALLBACK = 1500000; // appSettings.maxStreamingBitrate's answer with nothing saved
var APP_AUTO = 120000000; // the app's device profile's MaxStreamingBitrate: its own Auto

// What the app's player gets for one network, Jellyfin's answer in hand.
function appPlayerBitrate(settings, inNetwork, answer) {
    if (!settings.enableAutomaticBitrateDetection(inNetwork, 'Video') || parseInt(settings.get('maxbitrate-Video-' + inNetwork) || '0', 10) > 0) {
        return answer; // a bitrate chosen in the settings, or one saved for this network
    }
    var what = 'Auto quality ' + (inNetwork ? 'at home' : 'away from home') + ' with nothing saved';
    if (answer !== AUTO_FALLBACK) {
        evidence('app-bitrate', 'clean', what + ': the app\'s player got ' + megabits(answer) + ' Mbps');
        return answer;
    }
    if (!bug('app-bitrate', what + ': the app\'s player got 1.5 Mbps')) {
        return answer;
    }
    applied('app-bitrate', what + ': gave the app\'s player its own Auto (120 Mbps) instead of 1.5 Mbps');
    return APP_AUTO;
}

function hookAppBitrate(player) {
    onPlay(player, '__wcfAppBitrate', function (options, play) {
        var settings = player.appSettings;
        if (!settings || typeof settings.maxStreamingBitrate !== 'function' || typeof settings.get !== 'function' || typeof settings.enableAutomaticBitrateDetection !== 'function') {
            return play();
        }
        // play() reads both bitrates and hands them to the app before it returns (nothing in it waits): answered
        // through this for that long only.
        return whileSwapped(settings, 'maxStreamingBitrate', function (max) {
            return function (inNetwork, mediaType, val) {
                var answer = max.apply(this, arguments);
                if (val === undefined && mediaType === 'Video' && typeof answer === 'number') {
                    try {
                        return appPlayerBitrate(settings, !!inNetwork, answer);
                    } catch (e) {
                        hookFailed('the app player\'s bitrate', e); // as Jellyfin answered
                    }
                }
                return answer;
            };
        }, play);
    });
}

FIXES['app-bitrate'] = function () {
    if (androidApp()) {
        whenSet('ExoPlayer', hookAppBitrate); // the app's ExoPlayerPlugin sets window.ExoPlayer as it is made
    }
};
