// ================================================================== fix: parental-refusal: jellyfin #17740, jellyfin-web #4447
//
// Every web client: once a signed-in user's access schedule has ended (Dashboard › Users › Parental Control), pages
// come up empty ("Nothing here") or keep loading, through reloads, and nothing says why. The server refuses every
// request of theirs with a bare 403. jellyfin-web signs the user out with "Access is currently restricted" only for a
// 403 carrying X-Application-Error-Code: ParentalControl (appRouter.onRequestFail, on its API client's requestfail
// event), and only jellyfin-apiclient's own requests (fetch) raise that event, not the SDK's (axios,
// XMLHttpRequest), which load most of 12.x's pages. And the message never shows: showForcedLogoutMessage hands its
// timer onForcedLogoutMessageTimeout unbound, which then reads forcedLogoutMsg off window and finds nothing.
// The fix's part on the server (Web/ParentalRefusal.cs) puts that header on such refusals. Here, a refusal carrying
// it that jellyfin-web wasn't told of (an SDK request's) is passed to the API client's requestfail through
// jellyfin-web's own Events, as jellyfin-apiclient passes its own, so the first refused request signs the user out:
// once for a burst of refused requests (2 s), not on the sign-in pages (jellyfin-web ignores it there), and not for a
// refusal the API client told of itself (its own requests: a listener of ours on that event hears them, and fetch's
// answer reaches us before the API client's handler, so the listener is in place by then). And the router's message
// function is wrapped on the router before jellyfin-web is told of a refusal (the same moment): Jellyfin's runs as
// its timer calls it, then a message it left set aside is shown with that same function, called on the router.
// Checking: on the server, a schedule refusal without the code is the bug and one Jellyfin marked itself a clean
// pass. Here, jellyfin-web leaving an SDK refusal unanswered for a second, or its message unshown, is the bug too,
// so a Jellyfin that fixed only the server keeps the fix; nothing here is a clean pass. Watching (off): the same is
// reported, and repaired from then on. Devices report while refused: the plugin's report endpoints ignore schedules.
var PARENTAL_CONTROL = 'ParentalControl';
// appRouter's PUBLIC_PATHS: where jellyfin-web ignores the refusal (signing in, the start wizard)
var PUBLIC_ROUTES = ['/addserver', '/selectserver', '/login', '/forgotpassword', '/forgotpasswordpin', '/wizardremoteaccess', '/wizardfinish', '/wizardlibrary', '/wizardsettings', '/wizardstart', '/wizarduser'];
var REFUSAL_EVERY = 2000; // one sign-out for the refused requests of a page
var REFUSAL_ANSWERED = 1000; // checking or watching: jellyfin-web's own time to answer an SDK refusal
var refusalToldAt = 0; // when jellyfin-web was last told of a ParentalControl refusal (by the API client or us)

// On the API client's requestfail, from jellyfin-apiclient's own requests, jellyfin-web, or this fix.
function refusalHeard(e, data) {
    if (data && data.status === 403 && data.errorCode === PARENTAL_CONTROL) {
        refusalToldAt = Date.now();
    }
}

// The router (window.Emby.Page): showForcedLogoutMessage hands its timer this.onForcedLogoutMessageTimeout, here the
// wrapper (set on the router itself), whichever way it is called. A message still set aside after Jellyfin's own
// function ran was never shown.
function hookMessage(router) {
    var show = router && router.onForcedLogoutMessageTimeout;
    if (typeof show !== 'function' || router.__wcfMessage) {
        return;
    }
    router.__wcfMessage = true;
    afterMethod(router, 'onForcedLogoutMessageTimeout', null, function () {
        var msg = router.forcedLogoutMsg;
        if (!msg || typeof msg !== 'string' || !bug('parental-refusal', 'jellyfin-web set its "access restricted" message aside and never showed it')) {
            return; // shown, or none set aside
        }
        show.call(router);
        applied('parental-refusal', 'showed jellyfin-web\'s "access restricted" message, which it never showed');
    });
}

// Every request's answer; ours to look at when it is a 403 carrying ParentalControl from the server the API client
// talks to.
function requestRefused(noted, status, header, method, url) {
    var client = window.ApiClient, ev = window.Events, address = null;
    if (status !== 403 || header('X-Application-Error-Code') !== PARENTAL_CONTROL || !client || !ev || typeof ev.trigger !== 'function') {
        return;
    }
    try {
        address = new URL(url, document.baseURI || window.location.href);
    } catch (e) { /* not an address */ }
    if (!address || serverPath(address.href, true) === null) {
        return; // another server's
    }
    if (!client.__wcfRefusalHeard) {
        client.__wcfRefusalHeard = true;
        onPlaybackEvent(client, 'requestfail', refusalHeard);
    }
    hookMessage(window.Emby && window.Emby.Page);
    var what = method + ' ' + address.pathname;
    setTimeout(function () {
        judgeRefusal(client, url, what);
    }, fixing('parental-refusal') ? 0 : REFUSAL_ANSWERED);
}

function judgeRefusal(client, url, what) {
    // Told since (the API client's own request: judged at most a second after it) or for another refused request of
    // the page, or on the sign-in pages (where a sign-out lands, should a timer of ours run late).
    if (Date.now() - refusalToldAt < REFUSAL_EVERY || PUBLIC_ROUTES.indexOf(routeOf(location.hash)) >= 0) {
        return;
    }
    if (!bug('parental-refusal', 'jellyfin-web didn\'t answer ' + what + ', refused by the access schedule')) {
        return;
    }
    try {
        window.Events.trigger(client, 'requestfail', [{ url: url, status: 403, errorCode: PARENTAL_CONTROL }]);
    } catch (e) {
        return; // a listener failed: jellyfin-web's to show
    } finally {
        refusalToldAt = Date.now();
    }
    applied('parental-refusal', 'signed out: the access schedule refused ' + what);
}

FIXES['parental-refusal'] = function () {
    onResponse(function () { return true; }, requestRefused); // before jellyfin-web's first request
};
