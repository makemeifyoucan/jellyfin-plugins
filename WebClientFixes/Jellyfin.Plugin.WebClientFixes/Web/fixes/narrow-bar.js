// ================================================================== fix: narrow-bar: jellyfin-web #8685
//
// Computers (the desktop layout), a window up to 896 px wide: the now-playing bar has no Previous, Play/Pause or Next,
// only mute and the menu. nowPlayingBar.scss (v12.4) hides the buttons in the middle there (188-192: they lie over the
// title, 92), and the play/pause at the right end, which is for the mobile layout, in every desktop window (178-181).
// Seen live on 12.4 with no plugin. Here the buttons in the middle show there too, set between the title, which gives
// them room, and the right end: one style rule. Feishin's small player bar keeps the same three (mobile-playerbar.tsx).
// Checking: the bar shown in such a window is the situation. Jellyfin's own layout is looked at with the rule taken off
// for a moment: no play/pause in the bar is the bug, one showing is a clean pass. Watching (off): the bug is reported,
// and the rule is on from then. The bar in such a window is noticed as it comes to show, or the window to be narrow,
// through a 1 ms style animation of this script's (animationstart), and looked at that once; with the fix simply on, it
// counts as stepping in, Jellyfin's layout looked at only for checks.
var NARROW_BAR = 'wcf-narrow-bar', NARROW_BAR_SHOWN = 'wcf-narrow-bar-shown';

function narrowBarShown(e) {
    var bar = e.animationName === NARROW_BAR_SHOWN && e.target && e.target.closest ? e.target.closest('.nowPlayingBar') : null;
    if (!bar) {
        return;
    }
    if (!fixing('narrow-bar')) {
        var playable = withoutClass(NARROW_BAR, function () {
            return Array.prototype.some.call(bar.querySelectorAll('.playPauseButton'), function (button) {
                return button.getClientRects().length > 0; // laid out: neither it nor what it's in hidden
            });
        });
        if (playable) {
            evidence('narrow-bar', 'clean', 'Jellyfin showed play/pause in the playing bar of a narrow window');
            return;
        }
        evidence('narrow-bar', 'bug', 'the playing bar of a narrow window had no play/pause');
    }
    if (ruleOn('narrow-bar')) {
        applied('narrow-bar', 'showed the playing bar\'s buttons in a window ' + window.innerWidth + ' px wide');
    }
}

FIXES['narrow-bar'] = function () {
    addStyle('@media all and (max-width: 56em) {\n' + // jellyfin-web's own width
        '.' + NARROW_BAR + '.layout-desktop .nowPlayingBarCenter { display: flex !important; position: static; flex: none; }\n' +
        '.layout-desktop .nowPlayingBarRight { animation: ' + NARROW_BAR_SHOWN + ' 1ms; }\n}\n' +
        '@keyframes ' + NARROW_BAR_SHOWN + ' { from { opacity: 1; } to { opacity: 1; } }');
    ruleOn('narrow-bar');
    document.addEventListener('animationstart', narrowBarShown, true);
};
