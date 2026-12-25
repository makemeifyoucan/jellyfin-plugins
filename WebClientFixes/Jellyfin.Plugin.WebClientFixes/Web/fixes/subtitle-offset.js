// ================================================================== fix: subtitle-offset: jellyfin-web #3783
//
// The subtitle offset box in the player takes any number, but Enter hands it to the slider beside it
// (subtitlesync.js: subtitleSyncSlider.updateOffset), a range input limited to -30..+30 s, which clamps it: 45
// becomes 30, the player gets 30, and the box then shows 30s. The video page's G and H keys (video/index.js:
// decrementOffset, incrementOffset) go through the same updateOffset, and stop at 30 the same way.
// updateOffset is the slider's own property, set as Jellyfin builds the subtitle sync UI (init, once a video page).
// A setter for it on HTMLInputElement.prototype takes that assignment and puts a wrapper there instead, so every
// offset asked for passes through it: one beyond the slider's range has the range widened to hold it, then
// Jellyfin's updateOffset sets it, once.
// Checking: an offset asked for beyond 30 s either way (the range jellyfin-web 12.x gives the slider) is the
// situation. Jellyfin's updateOffset runs as it is; the slider keeping it is a clean pass, cutting it back is the bug
// (and it is set again with the range widened, as the fix always does, and from then on for that slider). Watching
// (off): the same, without the clean pass; a cut is reported, set again, and the fix is back on.
var OFFSET_LIMIT = 30; // the slider's range in jellyfin-web 12.x (subtitlesync.template.html), either way

// Half the slider's step: what it rounds a value by (0.1 s steps), however wide its range.
function offsetSlack(slider) {
    var step = parseFloat(slider.step);
    return (step > 0 ? step / 2 : 0) + 1e-6;
}

// Widens the slider's range to hold value (to whole seconds, so its 0.1 s steps from min stay on tenths); whether it
// had to, for a value beyond the range by more than the slider rounds. A value too large for a number (Infinity, from
// some 300 digits typed) is left to Jellyfin, whose slider can't hold it at any range.
function widenOffset(slider, value) {
    var min = parseFloat(slider.min), max = parseFloat(slider.max), slack = offsetSlack(slider);
    if (!isFinite(value) || isNaN(min) || isNaN(max) || (value >= min - slack && value <= max + slack)) {
        return false;
    }
    slider.min = String(Math.min(min, Math.floor(value)));
    slider.max = String(Math.max(max, Math.ceil(value)));
    return true;
}

// Checking, Jellyfin's updateOffset having run: whether its slider cut asked short and the fix widened it, for
// Jellyfin's to run again.
function offsetCutShort(slider, asked) {
    if (!isFinite(asked) || Math.abs(asked) <= OFFSET_LIMIT + offsetSlack(slider)) {
        return false; // within Jellyfin's 30 s, or no number to keep: nothing to see
    }
    var got = parseFloat(slider.value);
    if (Math.abs(got - asked) <= offsetSlack(slider)) {
        evidence('subtitle-offset', 'clean', 'Jellyfin kept a subtitle offset of ' + asked + ' s');
        return false;
    }
    return bug('subtitle-offset', 'a subtitle offset of ' + asked + ' s came back as ' + got + ' s') && widenOffset(slider, asked);
}

// Jellyfin's updateOffset for one slider (update), wrapped.
function offsetWrapper(slider, update) {
    var range = slider.min + '..' + slider.max; // Jellyfin's own, as it gives the slider its updateOffset
    var widened = false; // the fix widened this slider's range: from then on it repairs it without looking
    var stretched = function (asked) {
        widened = true;
        applied('subtitle-offset', 'subtitle offset ' + asked + ' s kept (the slider stops at ' + range + ' s)');
    };
    var wrapped = function (sliderValue) {
        var asked = sliderValue === undefined ? 0 : parseFloat(sliderValue); // as Jellyfin's: none is 0
        var result;
        if (fixing('subtitle-offset') || widened) {
            var widen = attempt('the subtitle offset', widenOffset, [slider, asked]); // failing, Jellyfin's as it is
            result = update.apply(this, arguments);
            if (widen) {
                stretched(asked);
            }
            return result;
        }
        result = update.apply(this, arguments);
        if (attempt('the subtitle offset', offsetCutShort, [slider, asked])) { // failing, as Jellyfin left it
            widened = true; // repaired from then on, even if Jellyfin's own fails now
            try { // a step the fix takes: failing, listed, and the first answer, as Jellyfin left it
                result = update.apply(this, arguments);
                stretched(asked);
            } catch (e) {
                hookFailed('the subtitle offset', e);
            }
        }
        return result;
    };
    wrapped.__wcfOffset = true;
    return keepMarks(wrapped, update);
}

FIXES['subtitle-offset'] = function () {
    var proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
    if (!proto || Object.getOwnPropertyDescriptor(proto, 'updateOffset')) {
        return;
    }
    // An input's updateOffset becomes its own property, as a plain assignment makes it; the subtitle slider's wrapped.
    Object.defineProperty(proto, 'updateOffset', {
        configurable: true,
        get: function () { return undefined; },
        set: function (fn) {
            var own = fn;
            try {
                if (typeof fn === 'function' && this.classList.contains('subtitleSyncSlider')) {
                    own = offsetWrapper(this, fn);
                }
            } catch (e) { /* not an element (an object made from the prototype): as given */ }
            Object.defineProperty(this, 'updateOffset', { value: own, writable: true, configurable: true, enumerable: true });
        }
    });
};
