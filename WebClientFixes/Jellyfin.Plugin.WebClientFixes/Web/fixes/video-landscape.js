// ================================================================== fix: video-landscape: jellyfin-web #8974
//
// Phones and tablets in a browser (the mobile layout): a video never turns the screen to landscape by itself, so with
// the phone's own rotation off it stays small, between black bars. playbackorientation.js (v12.4) means to turn it as a
// video starts, but calls screen.orientation.lock without its object (20, 24), which always throws. Seen live on 12.4
// with no plugin. Called right it would be refused there all the same: Chrome on Android locks only a page in
// fullscreen (screen_orientation_provider.cc), Jellyfin's home-screen app included, and a video starts outside it.
// Here the screen turns while Jellyfin's own video player shows a video wider than it is tall in fullscreen: as the
// page goes fullscreen, and as a video's size is known in it (the next episode, fullscreen pressed before the video
// had loaded, or a stream loaded again, for another quality say, which playbackManager doesn't announce). Chrome's own
// player turns it then too. Leaving fullscreen lets go of the screen by itself, and Jellyfin leaves it as the player
// closes (htmlVideoPlayer's destroy).
// Left alone: the Android app, which turns by itself; trailers from the web (YouTube's player); a browser with no
// lock (iPhones, whose fullscreen is the system's own player). A lock refused (Chrome on a computer or a tablet) is
// nothing lost.
// Not checked: a Jellyfin that turns the screen itself only does it first. A plugin release retires it then (FixedIn).
function turnToVideo() {
    if (!document.fullscreenElement || !layoutIs('mobile')) {
        return;
    }
    var video = document.querySelector('.htmlvideoplayer'); // there while Jellyfin's own player has a video
    if (!video || !video.videoWidth) { // not loaded yet: loadedmetadata comes
        return;
    }
    if (video.videoWidth <= video.videoHeight) { // after a wide one, the screen turns as the phone does again
        screen.orientation.unlock();
        return;
    }
    screen.orientation.lock('landscape').then(function () {
        applied('video-landscape', 'turned the screen to landscape for a video in fullscreen');
    }, noop);
}

FIXES['video-landscape'] = function () {
    if (androidApp() || !screen.orientation || typeof screen.orientation.lock !== 'function') {
        return;
    }
    ['fullscreenchange', 'loadedmetadata'].forEach(function (type) {
        document.addEventListener(type, function () {
            attempt('a video in fullscreen', turnToVideo, []);
        }, true); // captured: a media element's events don't bubble
    });
};
