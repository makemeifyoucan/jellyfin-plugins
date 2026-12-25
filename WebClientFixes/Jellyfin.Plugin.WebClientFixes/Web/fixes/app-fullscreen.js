// ================================================================== fix: app-fullscreen: jellyfin-android #1133, #1850
//
// Android app, with Jellyfin's web player: after a video ends, or after it moves to a Chromecast or another device
// (Play To), the app stays fullscreen and locked in landscape, sometimes on a black video screen with the controls
// over it. The video page asks the app for fullscreen (and landscape) as it opens, but asks it back only when you
// leave the page while a video still plays here (video/index.js onViewHideStopPlayback): its stop handler drops that
// step before leaving, and a cast keeps the page open with nothing playing here. Here, once the page that asked has
// been left, or playback has moved to another device, and Jellyfin hasn't given fullscreen back within a second,
// the app is asked to leave fullscreen (the app then lets the screen turn again). Pressing Back on that page still
// stops the cast, as Jellyfin does. The page counts as left as it starts to close (onVideoPageClosing: the same
// viewbeforehide its own onViewHideStopPlayback gives fullscreen back on), whichever way it is left, also out of
// the document (Back to the dashboard after a video started there with "Play on", say): the page is heard from the
// moment it asks, ahead of its own handlers (added after it asks) in older web views too. Only the video page's
// request is this bug's: the page asks as viewManager makes its controller, its view already in the document and
// not hidden. The book reader asks for fullscreen too where the browser can't give it (BookOsd, in a dialog over
// another page, no view of viewManager's), and gives it back itself.
// Checking: Jellyfin giving it back by itself is a clean pass; not doing so is the bug (and it's given back, as the
// fix always does). Watching (off): staying fullscreen is reported, and the fix is back on.
var appFullscreen = null; // { video }: while the app is fullscreen, whether the video page asked for it

// The video page's view as it is made or shown, or null: viewManager keeps up to three views in the document, the
// ones not shown hidden (class 'hide'), an earlier video page's among them.
function shownVideoPage() {
    return document.querySelector('#videoOsdPage:not(.hide)');
}

function hookAppShell(shell) {
    if (!shell || typeof shell.enableFullscreen !== 'function' || typeof shell.disableFullscreen !== 'function') {
        return;
    }
    shell.__wcfFullscreen = true;
    beforeMethod(shell, 'enableFullscreen', function () {
        var page = shownVideoPage();
        appFullscreen = { video: !!page };
        if (page) {
            hearVideoPage(page); // already, as the page asks (ahead of its handlers in older web views too)
        }
    });
    beforeMethod(shell, 'disableFullscreen', function () {
        appFullscreen = null;
    });
}

function videoPageLeft() {
    stillFullscreen('the video page was left');
}

function hookPlayerChanges(pm) {
    onPlaybackEvent(pm, 'playerchange', function (e, player) {
        if (player && !player.isLocalPlayer) {
            stillFullscreen('playback moved to ' + String(player.name || 'another device').slice(0, 40));
        }
    });
}

// A sign (why) that the app may be left fullscreen: looked at a second later, if the video page asked for it.
function stillFullscreen(why) {
    var asked = appFullscreen;
    if (!asked || !asked.video || asked.checking) {
        return; // not the video page's, or a check is already on its way (two signs within a second): one is enough
    }
    asked.checking = true;
    setTimeout(function () {
        if (appFullscreen === null) {
            evidence('app-fullscreen', 'clean', 'Jellyfin left fullscreen by itself (' + why + ')');
            return;
        }
        if (appFullscreen !== asked) {
            return; // asked for again meanwhile (another video's page): that says nothing either way
        }
        if (bug('app-fullscreen', 'the app stayed fullscreen after ' + why) && window.NativeShell) {
            window.NativeShell.disableFullscreen();
            applied('app-fullscreen', 'left fullscreen (and the landscape lock): ' + why);
        }
    }, 1000);
}

FIXES['app-fullscreen'] = function () {
    // The Android app only: LG's webOS app has a NativeShell with the same two functions, without this bug.
    if (androidApp()) {
        whenSet('NativeShell', hookAppShell); // the app's native shell (nativeshell.js)
        onVideoPageClosing(videoPageLeft);
        withPlaybackManager(hookPlayerChanges);
    }
};
