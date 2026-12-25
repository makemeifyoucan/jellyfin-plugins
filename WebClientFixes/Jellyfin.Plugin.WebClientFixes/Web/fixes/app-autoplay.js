// ================================================================== fix: app-autoplay: jellyfin-android #2259
//
// Android app, with Jellyfin's web player: a video started without a tap in the seconds before (from SyncPlay, from
// "Play on" this phone on another device, or a start that takes a while) stays black at 0:00 with no controls, and
// tapping it does nothing. The app's web view keeps mediaPlaybackRequiresUserGesture at its default, so each audio
// or video element's first play() needs a tap from the last few seconds. jellyfin-web swallows the refusal
// (htmlMediaHelper.js playWithPromise: NotAllowedError, "the user can still click the play button on the video
// element", which has no controls) and waits for the video to start before it opens the player page, which then
// never happens. Here, once play() on jellyfin-web's video element was refused for want of a tap, the next tap (not
// on a button or link, which do their own thing) or key press starts it, if it is still paused with something
// loaded, after Jellyfin's own handlers had that tap; the tap's permission lasts a few seconds. Audio refused the same
// way is started by a tap too, but there Jellyfin's now-playing bar shows it paused and its own play button works.
// Checking: an element's first play() made without a recent tap is the situation behind the bug (a later one
// tells nothing: a played element no longer needs a tap); the web view letting it play is a clean pass, refusing it
// is the bug. Watching (off): a refusal is reported, and from then on the next tap starts it.
var tapStarts = null; // the element the next tap starts

// A tap on a control (a button, link or field), or a key that goes back or types: Jellyfin's to handle.
function leftToJellyfin(e) {
    if (e.type === 'keydown') {
        return /^(Escape|Backspace|GoBack|BrowserBack)$/.test(e.key || '') || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '');
    }
    return !!(e.target.closest && e.target.closest('button, a[href], input, select, textarea, [role="button"]'));
}

function mediaKind(el) {
    return el.tagName === 'VIDEO' ? 'a video' : 'audio';
}

function tapToStart(e) {
    var media = tapStarts;
    if (!media) {
        return;
    }
    if (leftToJellyfin(e)) {
        return; // still waiting for a tap
    }
    tapStarts = null;
    document.removeEventListener('click', tapToStart, true);
    document.removeEventListener('keydown', tapToStart, true);
    setTimeout(function () {
        if (!media.isConnected || !media.paused || !hasSource(media)) {
            return; // gone, or started by Jellyfin's own handler for this tap
        }
        var p = media.play();
        if (p && typeof p.then === 'function') {
            // refused again: waiting for the next tap (watchPlay)
            p.then(function () {
                applied('app-autoplay', 'started ' + mediaKind(media) + ' the app held back until a tap');
            }, noop);
        }
    }, 0);
}

function startOnTap(media) {
    if (!tapStarts) {
        document.addEventListener('click', tapToStart, true);
        document.addEventListener('keydown', tapToStart, true);
    }
    tapStarts = media;
}

function watchPlay(el, result) {
    if (!result || typeof result.then !== 'function' || !jellyfinMedia(el)) {
        return;
    }
    var ua = navigator.userActivation, untapped = !el.__wcfPlayed && !!ua && ua.isActive === false;
    el.__wcfPlayed = true;
    result.then(function () {
        if (untapped) {
            evidence('app-autoplay', 'clean', 'the app played ' + mediaKind(el) + ' started without a tap');
        }
    }, function (e) {
        if (!e || e.name !== 'NotAllowedError') {
            return;
        }
        if (bug('app-autoplay', 'the app refused to play ' + mediaKind(el) + ' started without a tap') && el.isConnected) {
            startOnTap(el);
        }
    });
}

// play() answers with its own promise: Jellyfin's own handling of a refusal is untouched.
function hookMediaPlay() {
    afterMethod(window.HTMLMediaElement && window.HTMLMediaElement.prototype, 'play', null, function (media, args, result) {
        watchPlay(media, result);
    }, 'HTMLMediaElement.play');
}

FIXES['app-autoplay'] = function () {
    // The Android app only: browsers allow a play() once the page has had any tap, and their users press play.
    if (androidApp()) {
        hookMediaPlay();
    }
};
