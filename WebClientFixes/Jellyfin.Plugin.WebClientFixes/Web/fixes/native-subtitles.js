// ================================================================== fix: native-subtitles: jellyfin-web #6728, #8621
//
// Chrome, Edge, Brave and other Chromium browsers on a computer: in fullscreen, subtitles drawn by the browser's own
// text track renderer vanish once the player's controls fade out, mostly on 1440p and 4K screens, and come back
// while the mouse moves (also #5665, #8622). Jellyfin's own subtitle element (subtitle styling "Custom") isn't
// affected, and "Auto" already picks it for Firefox, Safari and others, but not for Chromium
// (subtitleStyles.ts useCustomSubtitles). jellyfin-web reads the styling from localStorage
// (<user id>-localplayersubtitleappearance3) each time it loads a subtitle track, so while a video player is open,
// "Auto" reads as "Custom" there on desktop Chromium. "Native" or "Custom" chosen in the settings are left alone, and
// nothing is written back.
// userSettings.getSubtitleAppearanceSettings merges what it reads into a shared defaults object, so a "Custom" read
// during playback would stick for the rest of the page and show on the subtitle settings page. Outside the player a
// missing styling therefore reads as an explicit "Auto", which is what missing means.
// Checking: once a page, the styling reads as Jellyfin's own "Auto" for one video, to see what Jellyfin picks by
// itself: the browser's text track (the bug: the fix is still needed, and it's back from the next subtitle track on)
// or its own subtitle element (fixed: Jellyfin fixed it, and the fix stands down). Only outside fullscreen, and three
// tries a page at most.
var SUBTITLE_KEY = 'localplayersubtitleappearance3';
var USER_SUBTITLE_KEY = '-' + SUBTITLE_KEY; // the end of a user's own: '<user id>-' + SUBTITLE_KEY
var probe = null, probes = 0, probed = false;

function desktopChromium() {
    var ua = navigator.userAgent || '';
    return /Chrome\/\d+/.test(ua)
        && !/Android|Mobile|; wv\)|Tizen|Web0S|webOS|SmartTV|SMART-TV|CrKey|PlayStation|Xbox/i.test(ua);
}

function browserName() {
    var ua = navigator.userAgent || '';
    var m = /Edg\/(\d+)/.exec(ua) || /OPR\/(\d+)/.exec(ua) || /Chrome\/(\d+)/.exec(ua);
    return m ? ({ Edg: 'Edge', OPR: 'Opera' }[m[0].split('/')[0]] || 'Chrome') + ' ' + m[1] : 'Chromium';
}

// Read for every storage read jellyfin-web makes: nothing is made to tell.
function isSubtitleKey(key) {
    return typeof key === 'string'
        && (key === SUBTITLE_KEY || key.indexOf(USER_SUBTITLE_KEY, key.length - USER_SUBTITLE_KEY.length) !== -1);
}

// A read of the styling, on desktop Chromium (the only place the hook is installed).
function subtitleStylingRead(value) {
    if (!repairing('native-subtitles')) {
        return value; // Jellyfin picks its own subtitle element by itself (a check saw it): as stored
    }
    var settings;
    try {
        settings = JSON.parse(value || '{}');
    } catch (e) {
        return value;
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        return value;
    }
    if (settings.subtitleStyling && settings.subtitleStyling !== 'Auto') {
        return value; // Native or Custom chosen
    }
    var video = document.querySelector('.videoPlayerContainer video');
    if (video && checking('native-subtitles') && probeFor(video)) {
        settings.subtitleStyling = 'Auto';
        return JSON.stringify(settings);
    }
    settings.subtitleStyling = video ? 'Custom' : 'Auto';
    if (video && !video.__wcfSubtitleStyling) {
        // counted once a video element (marked: nothing here keeps one Jellyfin has removed)
        video.__wcfSubtitleStyling = true;
        applied('native-subtitles', 'subtitle styling Auto: Jellyfin\'s subtitle element (' + browserName() + ')');
    }
    return JSON.stringify(settings);
}

function manualTracksShowing(video) {
    var shown = [], tracks = video.textTracks || [];
    for (var i = 0; i < tracks.length; i++) {
        if (String(tracks[i].label || '').indexOf('manualTrack') >= 0 && tracks[i].mode === 'showing') {
            shown.push(tracks[i]);
        }
    }
    return shown;
}

// Whether this video is the one Jellyfin's own choice is being seen on (starting that if none was yet). The look
// polls the page four times a second, for 10 s at most: the one timer of its kind in this script, and only while
// checking.
function probeFor(video) {
    if (probe) {
        return probe.video === video;
    }
    if (probed || probes >= 3 || document.fullscreenElement || document.webkitFullscreenElement) {
        return false;
    }
    probes++;
    var p = probe = { video: video, inner: document.querySelector('.videoSubtitlesInner'), shown: manualTracksShowing(video), tries: 0 };
    p.timer = setInterval(function () {
        var inner = document.querySelector('.videoSubtitlesInner');
        if (inner && inner !== p.inner) {
            endProbe(p, 'fixed');
        } else if (manualTracksShowing(video).some(function (t) { return p.shown.indexOf(t) < 0; })) {
            endProbe(p, 'bug');
        } else if (++p.tries >= 40 || !video.isConnected) {
            endProbe(p, null); // no subtitles in 10 s, or the video closed: next video, or next subtitle track
        }
    }, 250);
    return true;
}

function endProbe(p, result) {
    clearInterval(p.timer);
    if (probe === p) {
        probe = null;
    }
    if (!result) {
        return;
    }
    probed = true;
    if (result === 'bug') {
        bug('native-subtitles', 'subtitle styling Auto: the browser\'s text track (' + browserName() + ')');
    } else {
        fixed('native-subtitles', 'subtitle styling Auto: Jellyfin\'s subtitle element (' + browserName() + ')');
    }
}

function hookSubtitleStyling() {
    afterMethod(window.Storage && window.Storage.prototype, 'getItem', '__wcfSubtitles', function (storage, args, value) {
        if (isSubtitleKey(args[0]) && storage === window.localStorage) {
            return subtitleStylingRead(value);
        }
    }, 'Storage.getItem');
}

FIXES['native-subtitles'] = function () {
    // Only where the bug is (desktop Chromium), and only while repairing or checking: elsewhere storage reads go
    // straight to the browser.
    if (repairing('native-subtitles') && desktopChromium()) {
        hookSubtitleStyling(); // before jellyfin-web reads its settings
    }
};
