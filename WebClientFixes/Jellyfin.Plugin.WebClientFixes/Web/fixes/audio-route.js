// ================================================================== fix: audio-route: not reported
//
// Android app: music and audiobooks answer Jellyfin's own controls (the now-playing bar's pause, seek, stop and play)
// about half a second late, on the speaker and on Bluetooth; videos, which play in the app's own player, and audio
// in browsers on a computer answer at once. jellyfin-web's audio player (htmlAudioPlayer setCurrentSrc) routes its
// <audio> element through a Web Audio context and a gain node (addGainElement) only with audio normalization on
// (TrackGain or AlbumGain, the default; never on iOS), and then it answers at once; with normalization off the
// element plays as it is. Chromium on Android seems to play a plain media element through a power-saving output
// with deep buffers, and Web Audio through its low-latency one. Not reported to Jellyfin.
// Here, once jellyfin-web's audio player plays with normalization off and nothing routes its element, the element is
// routed as addGainElement routes it, with a gain of 1, and that gain node handed to the player as its own
// (gainNode, normalizationGain 1): normalization turned on later then sets the node, where routing the element again
// would fail (an element is routed once, for good) and leave a new context behind on every track. Only while
// wake-audio is on the page (on, checked or watched): Android suspends such a context whenever something else takes
// the audio, and Jellyfin never wakes it. The element is routed once its context runs (one made without a tap may
// start suspended, and the element would play silence into it; the app's web view lets Web Audio start without
// one), and only an element that asks for CORS (Web Audio gets silence from another site's media fetched without
// it, and the element stays routed for whatever it plays next). The context keeps the low-latency output open until
// the app closes, as normalization's does: some battery. Only jellyfin-web's audio player and its element: another
// plugin's player plays in an element of its own, routed through Web Audio or not as that plugin decides, and is left
// alone.
// Checking and watching: jellyfin-web's audio player playing with normalization off is the situation behind the bug.
// A graph jellyfin-web built itself while normalization was off is a clean pass; none at all is the bug. The delay
// itself can't be seen from the page, only its cause.
var NORMALIZATION_KEY = '-selectAudioNormalization'; // the end of userSettings' '<user id>-selectAudioNormalization'
var audioRoute = null; // { el, ctx }: the element routed here, or waiting for its context to run (once a page)

// Audio normalization off, as jellyfin-web reads it (userSettings.selectAudioNormalization, TrackGain when unset);
// false where it can't be read.
function normalizationOff() {
    var value = userSetting(NORMALIZATION_KEY);
    return !!value && value !== 'TrackGain' && value !== 'AlbumGain';
}

// jellyfin-web's audio player (htmlAudioPlayer), if el is its element.
function audioPlayerOf(pm, el) {
    var players = (typeof pm.getPlayers === 'function' && pm.getPlayers()) || [];
    return players.filter(function (p) {
        return p && p.id === 'htmlaudioplayer' && p._mediaElement === el;
    })[0] || null;
}

// Media the page may read, now and in everything the element plays next (routed once, it stays routed): an element
// that asks for CORS (crossOrigin), which jellyfin-web sets for all but remote media sources and never takes off, so
// whatever it loads later is fetched with CORS too. One without it (only remote sources so far, perhaps from the
// page's own address or through hls.js) could next play another site's media without CORS, silent through Web Audio.
function readableMedia(el) {
    return !!el.crossOrigin;
}

// Jellyfin's element routed while normalization is off by anything but this fix (jellyfin-web, if it routes it
// anyway, or something else) is marked, for the clean pass: a graph jellyfin-web built while normalization was on
// stays once it is turned off, and tells nothing. Only Jellyfin's elements come here (the shared hook leaves another
// plugin's own out), and only the audio player's mark is read.
function noteRoute(ctx, el) {
    if (!(audioRoute && audioRoute.ctx === ctx) && normalizationOff()) {
        el.__wcfRoutedOff = true;
    }
}

function closeContext(ctx) {
    if (typeof ctx.close === 'function') {
        ignoreFailure(ctx.close());
    }
}

// fn() once ctx runs: at once if it does; else once resume() settles, which it does when the context may start (at
// the next tap or key press, where the browser wants one: Chrome before any tap on the page). Not if it is closed.
function whenRunning(ctx, fn) {
    var done = false;
    var stop = function () {
        done = true;
        document.removeEventListener('click', resume, true);
        document.removeEventListener('keydown', resume, true);
    };
    var settle = function () {
        if (!done && ctx.state === 'running') {
            stop();
            fn();
        }
    };
    var resume = function () {
        if (ctx.state === 'closed') {
            stop();
            return;
        }
        try {
            ignoreFailure(Promise.resolve(ctx.resume()).then(settle));
        } catch (e) { /* the next tap tries again */ }
    };
    if (ctx.state === 'running') {
        settle();
        return;
    }
    document.addEventListener('click', resume, true);
    document.addEventListener('keydown', resume, true);
    resume();
}

function routeAudio(player, el) {
    var AC = window.AudioContext || window.webkitAudioContext, ctx;
    try {
        ctx = new AC();
    } catch (e) {
        say('audio-route: no Web Audio context: ' + message(e));
        return;
    }
    var route = audioRoute = { el: el, ctx: ctx };
    whenRunning(ctx, function () {
        if (player.gainNode || contextsFor(el).length) {
            // jellyfin-web (normalization turned on), or something else, routed it meanwhile
            closeContext(ctx);
            if (audioRoute === route) {
                audioRoute = null;
            }
            return;
        }
        var source;
        try {
            source = ctx.createMediaElementSource(el); // hooked: wake-audio wakes ctx from now on
        } catch (e) {
            say('audio-route: could not route the audio player: ' + message(e));
            closeContext(ctx); // and not tried again on this page
            return;
        }
        var gain = ctx.createGain();
        source.connect(gain);
        gain.connect(ctx.destination);
        player.gainNode = gain;
        player.normalizationGain = 1;
        applied('audio-route', 'routed the audio player through Web Audio (normalization off)');
    });
}

// jellyfin-web's audio player started playing (its "playing", also after a pause or a wait for data).
function judgeAudioRoute(pm, el) {
    if (audioRoute && audioRoute.el === el) {
        return; // routed here, or waiting for its context to run
    }
    var player = audioPlayerOf(pm, el);
    if (!player || !normalizationOff()) {
        return; // with normalization on, jellyfin-web routes it itself
    }
    if (player.gainNode) {
        if (el.__wcfRoutedOff) {
            evidence('audio-route', 'clean', 'jellyfin-web played its audio through Web Audio with normalization off');
        }
        return;
    }
    if (contextsFor(el).length) {
        return; // routed by something else already: left as it is
    }
    if (bug('audio-route', 'the audio player played without Web Audio (normalization off)') && readableMedia(el) && (repairing('wake-audio') || watching('wake-audio'))) {
        routeAudio(player, el);
    }
}

FIXES['audio-route'] = function () {
    // The Android app only, where the delay was seen. Chrome on Android plays media the same way and may have it
    // too, but it hasn't been checked there.
    if (!androidApp()) {
        return;
    }
    onAudioRoute(noteRoute);
    hookAudioContext(); // before jellyfin-web creates its context
    withPlaybackManager(function (pm) {
        // Media "playing" events don't bubble: heard in the capture phase.
        document.addEventListener('playing', function (e) { judgeAudioRoute(pm, e.target); }, true);
    });
};
