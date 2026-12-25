// ================================================================== shared: Web Audio
// The Web Audio contexts that route one of Jellyfin's own media elements (jellyfinMedia, as createMediaElementSource's
// argument): jellyfin-web's audio player makes one with audio normalization on (htmlAudioPlayer addGainElement), and
// so does audio-route. A context another plugin routes an element of its own through is left out: its player, and
// its audio, are its own to look after. Hooked before jellyfin-web starts; every call goes on to the method as it was
// (another plugin's wrapper too, made before this one or after it), and each fn(ctx, el, first) given to onAudioRoute
// hears of every one of Jellyfin's elements routed, first saying it is ctx's first, and one failing can't reach the
// caller.
var contexts = [], routes = [], routeFns = []; // routes[i]: Jellyfin's elements contexts[i] routes

function onAudioRoute(fn) {
    routeFns.push(fn);
}

// The contexts that route el, or with no element, those routing one that plays.
function contextsFor(el) {
    return contexts.filter(function (ctx, i) {
        return el ? routes[i].indexOf(el) >= 0 : routes[i].some(elementPlays);
    });
}

function hookAudioContext() {
    [window.AudioContext, window.webkitAudioContext].forEach(function (AC) {
        if (!AC || !AC.prototype || AC.prototype.__wcfHooked || typeof AC.prototype.createMediaElementSource !== 'function') {
            return;
        }
        AC.prototype.__wcfHooked = true;
        afterMethod(AC.prototype, 'createMediaElementSource', null, function (context, args) {
            var el = args[0];
            if (!jellyfinMedia(el)) {
                return; // another plugin's element: its context isn't Jellyfin's
            }
            var i = contexts.indexOf(context), first = i < 0;
            if (first) {
                i = contexts.push(context) - 1;
                routes[i] = [];
            }
            if (routes[i].indexOf(el) < 0) {
                routes[i].push(el);
            }
            callEach(routeFns, [context, el, first], 'an audio route');
        });
    });
}

// ################################################################## fixes for Android
