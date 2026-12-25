// ================================================================== fix: kde-media-keys: jellyfin-web #5208, #5087
//
// KDE Plasma with the Plasma Browser Integration extension (Firefox, Chrome and other Chromium browsers): once
// Jellyfin has changed page, Plasma's media widget and the media keys still show the track and Play/Pause works, but
// Next and Previous are greyed out until the page is reloaded. viewManager.js (dispatchViewEvent) sends "pagehide"
// from the old view on every change of view (legacy pages as they change, React pages through Page.tsx's hideView())
// as a CustomEvent with bubbles: true, so it reaches window. The extension's content script listens for pagehide on
// window, the browser's sign of the page going away: it tells Plasma the player is gone and empties its list of the
// page's media session actions. Its page script sends that list again only when navigator.mediaSession's
// setActionHandler changes it, and jellyfin-web sets its handlers once, at start-up (mediaSessionSubscriber.ts), so
// Next and Previous stay gone. Here a pagehide from one of the page's elements stops at the document, short of
// window: jellyfin-web listens for its page events only on the document (pageClassOn, pageIdOn, jQuery's delegation),
// plugin pages on their views, and those listeners still hear it. The browser's real pagehide is fired on window
// alone, so this never sees it. Only where the extension's media session shim is on the page: its page script
// replaces setActionHandler with its own and defines metadata and playbackState as accessors, all own properties of
// navigator.mediaSession (a browser's own are on MediaSession's prototype). An own setActionHandler alone isn't
// the extension: another plugin may wrap it too, for chapter keys (0.16.0.0 took every browser with one for Plasma's).
// The extension listens for none of jellyfin-web's other page events (pagebeforehide, pageshow), and they are left
// as they are.
// Checking: a page change (jellyfin-web's viewhide, sent just before its pagehide) with the shim on the page is the
// situation; its pagehide reaching the document on its way to window is the bug (and it stops there, as the fix
// always does), none on its way there a clean pass. Watching (off): the bug is caught at the document as well, so it
// is reported, and the fix is back on, before window hears that pagehide.
// checking: a page change being looked at, until its pagehide or a moment without one
var pageChange = null;

// The Plasma Browser Integration's shim of the media session, on this page: its own setActionHandler and its
// playbackState accessor. Another plugin may wrap setActionHandler too, and add an own metadata accessor (for lock
// screen chapters, over a browser's own session only: the shim's metadata isn't configurable), but the playback state
// is the browser's to keep, so an own playbackState still tells the shim apart.
function mediaSessionShim() {
    var session = navigator.mediaSession;
    if (!session || !Object.prototype.hasOwnProperty.call(session, 'setActionHandler')) {
        return false;
    }
    var state = Object.getOwnPropertyDescriptor(session, 'playbackState');
    return !!state && typeof state.get === 'function';
}

// jellyfin-web's page-change pagehide (a CustomEvent from a view), on its way to window.
function onPageHide(e) {
    if (!(e instanceof CustomEvent) || e.target.nodeType !== 1 || !mediaSessionShim()) {
        return;
    }
    if (pageChange) {
        pageChange.reached = true;
    }
    if (!bug('kde-media-keys', 'a page change sent pagehide on to the window, where the Plasma Browser Integration takes it for the page closing')) {
        return;
    }
    // the document's other listeners still hear it, window's don't
    e.stopPropagation();
    applied('kde-media-keys', 'kept a page change\'s pagehide from the window, so the Plasma Browser Integration keeps Next and Previous');
}

// A page change (checking): judged once its pagehide, sent in the same step, has had its turn.
function onViewHide() {
    if (pageChange || !mediaSessionShim()) {
        return;
    }
    var look = pageChange = { reached: false };
    setTimeout(function () {
        pageChange = null;
        if (!look.reached) {
            evidence('kde-media-keys', 'clean', 'a page change sent no pagehide on to the window');
        }
    }, 0);
}

FIXES['kde-media-keys'] = function () {
    if (androidApp()) {
        return; // no browser extensions in the app
    }
    // as it bubbles: listeners on the views have heard it
    document.addEventListener('pagehide', onPageHide);
    if (checking('kde-media-keys')) {
        // capturing: heard however Jellyfin sends it
        document.addEventListener('viewhide', onViewHide, true);
    }
};
