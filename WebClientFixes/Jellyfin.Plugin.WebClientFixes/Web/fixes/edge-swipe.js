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
// And a style rule lets taps through the side menu while it is shut (its paper is deaf then, sideMenuShut): fading out, on
// Android's swipe or its own, its backdrop would still open it, for 0.2 s, or 0.4 s after a swipe with moves (setPosition
// gives it a transition of its visibility too). Without :has (Chromium before 105) those moments stay.
// Checking: a touchcancel with the shut menu held is the situation. The menu gone some time after it, with no new touch,
// is a clean pass; still held is the bug, and it is let go then. Stepping in counts once per page load: every Back swipe
// would push the other fixes' entries out of the log.
var MENU_JUDGED = 600; // well past MUI's fade (195 ms), also while a page is being drawn
var edgeSwipeLook = null;

// The side menu, showing: open, held for a swipe, or fading out.
function sideMenuShown() {
    return document.querySelector('.MuiDrawer-root.MuiModal-root:not(.MuiModal-hidden)');
}

function letMenuGo(menu) {
    var held = sideMenuShut(menu);
    endMenuTouch();
    if (held && !W.applied['edge-swipe']) {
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
        ruleOn('edge-swipe');
        letMenuGo(menu);
    }
}

// A new touch: what the menu does from here on is no longer the old one's.
function dropMenuLook() {
    clearTimeout(edgeSwipeLook);
}

FIXES['edge-swipe'] = function () {
    addStyle('.wcf-edge-swipe .MuiDrawer-root.MuiModal-root:has(> .MuiDrawer-paper[style*="pointer-events: none"]) { pointer-events: none; }');
    ruleOn('edge-swipe');
    document.addEventListener('touchcancel', function () {
        var menu = sideMenuShown();
        if (menu && fixing('edge-swipe')) {
            attempt('a touch taken over', letMenuGo, [menu]);
        } else if (menu && sideMenuShut(menu)) {
            dropMenuLook();
            edgeSwipeLook = setTimeout(attempt, MENU_JUDGED, 'a touch taken over', judgeMenu, [menu]);
            document.addEventListener('touchstart', dropMenuLook, { capture: true, passive: true, once: true });
        }
    }, true);
};
