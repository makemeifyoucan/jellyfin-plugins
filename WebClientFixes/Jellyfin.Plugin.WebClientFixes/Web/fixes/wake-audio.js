// ================================================================== fix: wake-audio: not reported
//
// With audio normalization on (Jellyfin's default) the audio element plays through a Web Audio context that
// jellyfin-web creates once and never resumes. Android suspends it when something else takes the audio (the app's
// own video player, a call, another app); from then on audio loads but stays silent and frozen. Contexts that
// route one of Jellyfin's media elements are woken whenever one of those plays, and on the next tap if Android
// insists on one. Only Jellyfin's own: another plugin's player, its element and a context it routes that through,
// are its own to wake, and its element playing wakes nothing here.
// Checking and watching: media starting while a context that routes it sleeps gets 1.5 s for Jellyfin (or the
// browser) to wake it. Awake by then is a clean pass (counted on Android only, where the bug is); still asleep is the
// bug, and it's woken. Only the element that started counts: a video (jellyfin-web routes only its audio player
// through Web Audio) says nothing about the audio player's sleeping context.
var waitingForTap = false, lastWake = 0, wakes = 0, considering = null;

function asleep(ctx) {
    return ctx.state !== 'running' && ctx.state !== 'closed';
}

function wake(reason) {
    if (!repairing('wake-audio')) {
        return;
    }
    var any = false;
    contexts.forEach(function (ctx) {
        if (!asleep(ctx) || !ctx.resume) {
            return;
        }
        any = true;
        var was = ctx.state, p;
        try {
            p = ctx.resume();
        } catch (e) {
            p = Promise.reject(e);
        }
        Promise.resolve(p).then(function () {
            if (ctx.state === 'running') {
                applied('wake-audio', reason + ' (was ' + was + ')');
            } else {
                waitForTap();
            }
        }, function () {
            waitForTap();
        });
    });
    if (any) {
        wakes++;
    }
}

// el: the element that started (none: whichever routed element plays).
function considerWake(reason, el) {
    if (considering || !contextsFor(el).some(asleep)) {
        return;
    }
    var c = considering = { wakes: wakes };
    setTimeout(function () {
        considering = null;
        var routing = contextsFor(el);
        if (el ? !elementPlays(el) : !routing.length) {
            return; // paused or stopped meanwhile: nothing to tell
        }
        if (!routing.some(asleep)) {
            if (c.wakes === wakes && /Android/i.test(navigator.userAgent || '')) {
                evidence('wake-audio', 'clean', 'the audio output woke by itself (' + reason + ')');
            }
            return;
        }
        evidence('wake-audio', 'bug', 'the audio output was still ' + W.contextStates() + ' 1.5 s after ' + reason);
        wake(reason);
    }, 1500);
}

// Media starts or comes back: woken at once when on; given its chance first while checking or watching.
function mediaWakes(reason, el) {
    if (fixing('wake-audio')) {
        wake(reason);
    } else {
        considerWake(reason, el);
    }
}

function waitForTap() {
    if (waitingForTap) {
        return;
    }
    waitingForTap = true;
    var once = function () {
        waitingForTap = false;
        document.removeEventListener('pointerdown', once, true);
        document.removeEventListener('keydown', once, true);
        wake('tap');
    };
    document.addEventListener('pointerdown', once, true);
    document.addEventListener('keydown', once, true);
}

// A context went to sleep while an element it routes plays: woken (or, checking, given its chance), at most every
// 3 s, so a context the system keeps taking can't make a loop of it; within those 3 s, once they're up.
var sleepTimer = null;

function fellAsleep(ctx) {
    if (!asleep(ctx) || sleepTimer) {
        return;
    }
    var wait = lastWake + 3000 - Date.now();
    if (wait > 0) {
        sleepTimer = setTimeout(function () {
            sleepTimer = null;
            fellAsleep(ctx);
        }, wait);
        return;
    }
    var el = routes[contexts.indexOf(ctx)].filter(elementPlays)[0];
    if (el) {
        lastWake = Date.now();
        mediaWakes('asleep while playing', el);
    }
}

// For checking a device: the state of each context that routes Jellyfin's audio.
W.contextStates = function () {
    return contexts.map(function (c) { return c.state; }).join(',') || 'none';
};

FIXES['wake-audio'] = function () {
    onAudioRoute(function (ctx, el, first) {
        if (first && typeof ctx.addEventListener === 'function') {
            // Android suspending it says so: no need to look every second.
            ctx.addEventListener('statechange', function () { fellAsleep(ctx); });
        }
    });
    hookAudioContext(); // before jellyfin-web creates its context
    // Media "play" events don't bubble; listening in the capture phase sees every audio and video element's.
    document.addEventListener('play', function (e) {
        if (jellyfinMedia(e.target)) {
            mediaWakes('play', e.target);
        }
    }, true);
    onVisible(function () {
        if (anyMedia(function (el) { return jellyfinMedia(el) && elementPlays(el); })) {
            mediaWakes('back in front');
        }
    });
};
