// ================================================================== fix: letter-bar: jellyfin-web #8562
//
// Library pages (movies, shows, music) on windows from about 610 to 775 px tall, as on 1366×768 laptops and many
// phones: the letter bar beside the items runs off both ends, "#" and "A" under the top bar, where they can't be
// clicked, and "Y" and "Z" below the window. The bar (AlphabetPicker.tsx) centres its letters in a fixed box from
// under the top bar to the bottom of the window, and nothing keeps them to that box's height. Here they are kept
// inside it, scrolling when they don't fit: one style rule, as jellyfin-web #8598 proposes.
// Checking: a letter bar shown whose letters don't fit its box is the situation. Jellyfin's own layout is looked at
// with the rule taken off for a moment (within one script step, so nothing is drawn without it): letters running
// out of the box are the bug, letters kept inside it (or scrolling in it) are a clean pass. Watching (off): the bug
// is reported, and the rule is on from then. A bar is noticed as it is shown, through a 1 ms style animation of this
// script's (animationstart), and looked at that once; the rule mattering then counts as stepping in (with the fix
// simply on, that is the letters scrolling in their space: Jellyfin's own layout is looked at only for checks). The
// letters are the bar's one child (MUI's Paper), found by jellyfin-web's own class for the bar, not MUI's.
var LETTER_BAR = 'wcf-letter-bar', LETTER_BAR_SHOWN = 'wcf-letter-bar-shown';

function letterBarShown(e) {
    var letters = e.animationName === LETTER_BAR_SHOWN && e.target ? e.target.firstElementChild : null, box = e.target;
    if (!letters) {
        return;
    }
    if (fixing('letter-bar')) {
        if (letters.scrollHeight > letters.clientHeight + 1) {
            applied('letter-bar', 'kept the letter bar inside its space (' + letters.scrollHeight + ' px of letters in ' + letters.clientHeight + ' px)');
        }
        return;
    }
    var seen = withoutClass(LETTER_BAR, function () {
        var b = box.getBoundingClientRect(), p = letters.getBoundingClientRect();
        return { box: b, top: p.top, bottom: p.bottom, needs: Math.max(p.height, letters.scrollHeight), scroll: getComputedStyle(letters).overflowY };
    });
    if (!(seen.box.height > 0) || seen.needs <= seen.box.height + 1) {
        return; // the letters fit: nothing to tell
    }
    var size = Math.round(seen.needs) + ' px of letters in ' + Math.round(seen.box.height) + ' px';
    if (seen.scroll === 'auto' || seen.scroll === 'scroll' || (seen.top >= seen.box.top - 1 && seen.bottom <= seen.box.bottom + 1)) {
        evidence('letter-bar', 'clean', 'Jellyfin kept the letter bar inside its space (' + size + ')');
        return;
    }
    evidence('letter-bar', 'bug', 'the letter bar ran off its space (' + size + ')');
    if (ruleOn('letter-bar')) {
        applied('letter-bar', 'kept the letter bar inside its space (' + size + ')');
    }
}

FIXES['letter-bar'] = function () {
    // The class on <html> beats MUI's overflow: hidden on the bar's Paper.
    addStyle('.' + LETTER_BAR + ' .alphaPicker-fixed-right > * { max-height: 100%; overflow-y: auto; overflow-x: hidden; }\n' +
        '@keyframes ' + LETTER_BAR_SHOWN + ' { from { opacity: 1; } to { opacity: 1; } }\n' +
        '.alphaPicker-fixed-right { animation: ' + LETTER_BAR_SHOWN + ' 1ms; }');
    ruleOn('letter-bar');
    // Each bar shown is looked at once: for checks, and to count the times the rule mattered.
    document.addEventListener('animationstart', letterBarShown, true);
};
