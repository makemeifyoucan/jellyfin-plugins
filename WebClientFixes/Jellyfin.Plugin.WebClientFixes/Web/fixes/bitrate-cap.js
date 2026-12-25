// ================================================================== fix: bitrate-cap: jellyfin-web #8554
//
// Android (Chrome, and the app, which runs the same web client): with quality on Auto away from home, playback is
// capped far too low. jellyfin-web caps the measured bitrate by the connection's downlinkMax, which browsers give in
// megabits per second, but divides it by 8 first (getMaxBandwidth in bitrateTest.ts and ServerConnections.js): a
// byte rate used as a bit rate, so the cap is 8 times too low (5G reporting 100 Mbps: 8.75 Mbps; 2 Mbps: 0.175).
// Only Android Chrome and WebView report downlinkMax, and at home Jellyfin lifts the result to at least 140 Mbps, so
// it shows away from home. The app's own video player reads the same saved result. Jellyfin reads downlinkMax
// nowhere else, so here it reads 8 times larger, and the cap comes out as Jellyfin's maintainers say it should:
// 70% of the link's top speed.
// Jellyfin saves each detection away from home as maxbitrate-<Video|Audio>-false, which shows what its cap did.
// Checking: with the larger speed, a result exactly at the cap Jellyfin's formula gives means it still divides by 8
// (the bug); above it means it no longer does (a clean pass: Jellyfin fixed it). Below, the cap didn't matter, and
// nothing is told. Watching (off): a result exactly at the 8-times-too-low cap is the bug, and the fix is back on
// from the next detection on (Jellyfin keeps a detection for up to an hour).
var BITRATE_KEY = /^maxbitrate-(Video|Audio)-false$/;
var ANY_BITRATE_KEY = /^maxbitrate-(Video|Audio)-(true|false)$/;
var linkRead = null; // the last downlinkMax read and not yet settled by a save: { mbps, at }

// Jellyfin's own arithmetic, step by step, so the numbers match its to the last bit.
function jellyfinCap(mbps) {
    var max = mbps;
    max /= 8;
    max *= 1000000;
    max *= 0.7;
    return max;
}

// Whether downlinkMax is reported here: where it isn't (desktop browsers), Jellyfin sets no cap, nothing to fix.
function hookDownlinkMax() {
    var NI = window.NetworkInformation;
    return wrapGetter(NI && NI.prototype, 'downlinkMax', function (self, v) {
        if (typeof v === 'number' && v > 0 && v < Infinity) {
            linkRead = { mbps: v, at: Date.now() };
            if (repairing('bitrate-cap')) {
                return v * 8;
            }
        }
        return v;
    });
}

// A detection away from home was saved: what did the cap do? Each detection once (a cached one saved again isn't).
function bitrateSaved(key, value) {
    if (typeof key !== 'string' || !ANY_BITRATE_KEY.test(key)) {
        return;
    }
    // Any saved quality settles the read before it (one at home, or a sign-in's detection that is never saved would
    // otherwise be taken for the next save away from home): only a read seconds old belongs to this save.
    var read = linkRead && Date.now() - linkRead.at < 5000 ? linkRead : null;
    linkRead = null;
    var m = BITRATE_KEY.exec(key);
    var saved = m && read ? parseFloat(value) : NaN;
    if (!(saved > 0)) {
        return;
    }
    var link = read.mbps, buggy = jellyfinCap(link), meant = jellyfinCap(link * 8);
    var what = 'Auto ' + m[1].toLowerCase() + ' quality on a ' + link + ' Mbps link';
    if (repairing('bitrate-cap')) {
        if (saved > meant + 2) {
            evidence('bitrate-cap', 'clean', what + ': ' + megabits(saved) + ' Mbps, past the cap Jellyfin\'s division by 8 gives');
            return;
        }
        if (Math.abs(saved - meant) <= 2) {
            evidence('bitrate-cap', 'bug', what + ': at the cap Jellyfin\'s division by 8 gives');
        }
        if (saved > buggy + 2) {
            applied('bitrate-cap', what + ': ' + megabits(saved) + ' Mbps, where Jellyfin\'s cap stops at ' + megabits(buggy));
        }
    } else if (watching('bitrate-cap') && Math.abs(saved - buggy) <= 2) {
        evidence('bitrate-cap', 'bug', what + ': capped at ' + megabits(buggy) + ' Mbps');
    }
}

function hookBitrateSaves() {
    afterMethod(window.Storage && window.Storage.prototype, 'setItem', '__wcfBitrate', function (storage, args) {
        if (storage === window.localStorage) {
            bitrateSaved(args[0], args[1]);
        }
    }, 'Storage.setItem');
}

FIXES['bitrate-cap'] = function () {
    // Before jellyfin-web's first bitrate detection. Saves are looked at only where downlinkMax is reported (Android
    // Chrome and WebView): elsewhere no read ever comes before one.
    if (hookDownlinkMax()) {
        hookBitrateSaves();
    }
};
