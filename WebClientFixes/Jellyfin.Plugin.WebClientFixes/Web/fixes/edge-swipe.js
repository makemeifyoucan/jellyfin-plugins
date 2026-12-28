// ================================================================== fix: edge-swipe: not reported
//
// Phones that go back with a swipe from the screen's edge (Android: the app, and browsers): the first tap after a Back
// swipe from the left edge opens the side menu, or does nothing, instead of opening what was tapped. The side menu
// (@mui/material 6.5.0, SwipeableDrawer.js) shows itself, still shut, over the whole page at a touch within 20 px of
// that edge, and follows it to its touchend. Android takes a Back swipe over from the page, which then gets a
// touchcancel instead: MUI has no listener for it, and the menu stays held over the page. The next tap lands on its
// backdrop, whose onClose is a toggle in jellyfin-web (modern/AppLayout.tsx v12.4, 30 to 32 and 58): it opens. Seen
// live on 12.4 with no plugin. Here MUI is given the end of that touch, with no swipe done (endMenuTouch), as MUI's own
// pull request #50294 does; an open menu half pulled in by such a touch goes back to its place too.
// Checking: a touchcancel with the shut menu held is the situation. The menu gone some time after it, with no new touch,
// is a clean pass; still held is the bug, and it is let go then. Stepping in counts once per page load: every Back swipe
// would push the other fixes' entries out of the log.
var MENU_FADES = 300; // longer than either of MUI's steps in tapsThrough takes
var MENU_JUDGED = 600;
var edgeSwipeCounted = false, edgeSwipeLook = null;

// The side menu, showing: open, held for a swipe, or fading out.
function sideMenuShown() {
    return document.querySelector('.MuiDrawer-root.MuiModal-root:not(.MuiModal-hidden)');
}

// Taps go through the shut menu until it has faded out, and some time more: on its backdrop they would still open it, which
// after a swipe with moves is there for another 225 ms, hidden (the transition MUI's setPosition gives it covers its
// visibility too). hidden: the menu was, a time ago. Opened meanwhile, it takes taps again.
function tapsThrough(menu, hidden) {
    var through = sideMenuShut(menu) && !hidden;
    menu.style.pointerEvents = through ? 'none' : '';
    if (through) {
        setTimeout(tapsThrough, MENU_FADES, menu, sideMenuShown() !== menu);
    }
}

function letMenuGo(menu) {
    endMenuTouch();
    if (!sideMenuShut(menu)) {
        return;
    }
    tapsThrough(menu);
    if (!edgeSwipeCounted) {
        edgeSwipeCounted = true;
        applied('edge-swipe', 'let go of the side menu, held over the page after a Back swipe');
    }
}

function judgeMenu(menu) {
    if (!menu.isConnected) {
        return; // its page left, the menu with it
    }
    if (sideMenuShown() !== menu) {
        evidence('edge-swipe', 'clean', 'Jellyfin let go of the side menu after a swipe the phone took over');
    } else if (sideMenuShut(menu) && bug('edge-swipe', 'the side menu stayed held over the page after a swipe the phone took over')) {
        letMenuGo(menu);
    }
}

FIXES['edge-swipe'] = function () {
    document.addEventListener('touchcancel', function () {
        var menu = sideMenuShown();
        if (menu && fixing('edge-swipe')) {
            attempt('a touch taken over', letMenuGo, [menu]);
        } else if (menu && sideMenuShut(menu)) {
            clearTimeout(edgeSwipeLook);
            edgeSwipeLook = setTimeout(attempt, MENU_JUDGED, 'a touch taken over', judgeMenu, [menu]);
        }
    }, true);
    if (!fixing('edge-swipe')) {
        // A new touch: what the menu does from here on is no longer the old one's.
        document.addEventListener('touchstart', function () { clearTimeout(edgeSwipeLook); }, { capture: true, passive: true });
    }
};
