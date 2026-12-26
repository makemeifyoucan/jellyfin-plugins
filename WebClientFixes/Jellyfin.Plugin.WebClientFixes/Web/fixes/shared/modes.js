// ================================================================== shared: modes, the console, small helpers

// Repairs: switched on, or being checked. Watching: off, looking out for the bug. A check that saw Jellyfin fix the
// bug (fixed) leaves the mode 'off' for the rest of the page, which none of these answers to, as for a fix not on.
function repairing(fix) {
    return mode[fix] === 'fix' || mode[fix] === 'check';
}

function fixing(fix) {
    return mode[fix] === 'fix';
}

function checking(fix) {
    return mode[fix] === 'check';
}

function watching(fix) {
    return mode[fix] === 'watch';
}

function say(text) {
    try {
        console.info('[Web Client Fixes] ' + text);
    } catch (e) { /* no console */ }
}

// A fix that couldn't start, or a hook that threw: in the console and in W.failed (the start-up check reads it), each
// text once and the first 20 only, so a hook that throws at every request or render neither fills the console for as
// long as the page is open nor crowds out a different failure.
function noteFailure(text) {
    if (W.failed.length < 20 && W.failed.indexOf(text) < 0) {
        W.failed.push(text);
        say(text);
    }
}

// Never throws: the hooks call it on their way back to Jellyfin's own code (a play, an event's dispatch), where a
// throw would reach the caller.
function message(e) {
    try {
        return String((e && e.message) || e).slice(0, 120);
    } catch (x) {
        return 'an error that can\'t be read';
    }
}

// For a callback that has nothing to do, or a promise whose failure doesn't matter (failed: nothing changed).
function noop() {}

// A copy of o, with changes (optional) written over it.
function copyOf(o, changes) {
    var c = {};
    [o, changes].forEach(function (from) {
        for (var k in from) {
            if (Object.prototype.hasOwnProperty.call(from, k)) {
                c[k] = from[k];
            }
        }
    });
    return c;
}

// A copy of list in random order.
function shuffled(list) {
    var copy = list.slice();
    for (var i = copy.length - 1; i > 0; i--) {
        var j = Math.floor(Math.random() * (i + 1)), t = copy[i];
        copy[i] = copy[j];
        copy[j] = t;
    }
    return copy;
}

// A fix's handler that threw in a hook of jellyfin-web's or the browser's: what it hooks named in the console and
// W.failed. A step the fix takes through Jellyfin's code (a destroy, an invalidate, the router's back) failing is
// the fix's; Jellyfin's own listeners failing on an event Jellyfin would have had anyway are Jellyfin's, not listed.
function hookFailed(what, e) {
    noteFailure('could not hook ' + what + ': ' + message(e));
}

// f(args...)'s answer, or undefined when it throws (hookFailed: what it hooks named), so a fix failing stops neither
// the others nor the page.
function attempt(what, f, args) {
    try {
        return f.apply(null, args);
    } catch (e) {
        hookFailed(what, e);
        return undefined;
    }
}

// Calls each of fns with args (attempt).
function callEach(fns, args, what) {
    fns.forEach(function (f) {
        attempt(what, f, args);
    });
}

// Bits a second in megabits, to two places, for the log.
function megabits(bps) {
    return String(Math.round(bps / 10000) / 100);
}
