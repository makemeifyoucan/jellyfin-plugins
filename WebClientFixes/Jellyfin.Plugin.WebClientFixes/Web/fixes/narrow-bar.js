// ================================================================== fix: narrow-bar: jellyfin-web #8685
//
// Computers (the desktop layout), a window up to 896 px wide: the now-playing bar has no Previous, Play/Pause or Next,
// only mute and the menu. nowPlayingBar.scss (v12.4) hides the buttons in the middle there (188-192: they lie over the
// title, 83), and the play/pause at the right end, which is for the mobile layout, in every desktop window (178-181).
// Seen live on 12.4 with no plugin. Here the buttons in the middle show there too, set between the title, which gives
// them room, and the right end: one style rule.
// Checking: each time the bar comes to show in such a window, or the window gets that narrow, it is looked at
// (onShown), Jellyfin's own layout with the rule taken off for a moment: no play/pause in the bar is the bug, one
// showing is a clean pass. Watching (off): the bug is reported, and the rule is on from then. With the fix simply
// on nothing is looked at: each such time counts as stepping in.
var NARROW_BAR = 'wcf-narrow-bar', NARROW_BAR_SHOWN = 'wcf-narrow-bar-shown';

// Whether Jellyfin shows a play/pause in the bar by itself: one laid out, neither it nor what it's in hidden.
function jellyfinPlayPause(bar) {
    return withoutClass(NARROW_BAR, function () {
        return Array.prototype.some.call(bar.querySelectorAll('.playPauseButton'), function (button) {
            return button.getClientRects().length > 0;
        });
    });
}

function narrowBarShown(bar) {
    if (!fixing('narrow-bar')) {
        if (jellyfinPlayPause(bar)) {
            evidence('narrow-bar', 'clean', 'Jellyfin showed play/pause in the playing bar of a narrow window');
            return;
        }
        // Built in the phone layout, which hides the middle for good (nowPlayingBar.js 307-310), and the display mode
        // changed to desktop since: its missing buttons tell nothing of the narrow window.
        if (bar.querySelector('.nowPlayingBarCenter.hide')) { return; }
    }
    if (bug('narrow-bar', 'the playing bar of a narrow window had no play/pause') && ruleOn('narrow-bar')) {
        applied('narrow-bar', 'showed the playing bar\'s buttons in a window ' + window.innerWidth + ' px wide');
    }
}

FIXES['narrow-bar'] = function () {
    addStyle('@media all and (max-width: 56em) {\n' + // jellyfin-web's own width
        '.' + NARROW_BAR + '.layout-desktop .nowPlayingBarCenter { display: flex !important; position: static; flex: none; }\n' +
        '.layout-desktop .nowPlayingBar { animation: ' + NARROW_BAR_SHOWN + ' 1ms; }\n}');
    ruleOn('narrow-bar');
    onShown(NARROW_BAR_SHOWN, narrowBarShown);
};
