// ================================================================== fix: edge-swipe: not reported
//
// Phones that go back with a swipe from the screen's edge (Android: the app, and browsers): the first tap after a Back
// swipe from the left edge opens the side menu, or does nothing, instead of opening what was tapped. The side menu
// (@mui/material 6.5.0, SwipeableDrawer.js) shows itself, still shut, over the whole page at a touch within 20 px of
// that edge, and follows it to its touchend. Android takes a Back swipe over from the page, which then gets a
// touchcancel instead: MUI has no listener for it, and the menu stays held over the page. The next tap lands on its
// backdrop, whose onClose is a toggle in jellyfin-web (modern/AppLayout.tsx v12.4, 30 to 32 and 58): it opens. Seen
// live on 12.4 with no plugin. Here MUI is given the end of that touch, with no swipe done, as MUI's own pull request
// #50294 does; an open menu half pulled in by such a touch goes back to its place too.
// And a style rule lets taps through the side menu from the moment it shuts (MUI's ModalManager.js marks it aria-hidden
// then): fading out, after Android's swipe or its own, its backdrop would still open it, for 0.2 s, or 0.4 s after a swipe
// with moves (setPosition gives it a transition of its visibility too).
// Not checked after upgrades: finding out would mean leaving the menu held over the page, for the next tap to open.
// Stepping in counts once per page load: every Back swipe would push the other fixes' entries out of the log.
// Whether the side menu follows a touch, as MUI has it (SwipeableDrawer.js, touchDetected): 0 no, 1 yes, 2 once the page
// got a move of it.
var menuTouch = 0;

function letMenuGo() {
    if (!menuTouch) {
        return;
    }
    var menu = document.querySelector('.MuiDrawer-root.MuiModal-root:not(.MuiModal-hidden):not([aria-hidden="true"])');
    var held = menu && sideMenuShut(menu);
    // A plain touchend opens or closes the menu when the touch was fast or came past half of it (handleBodyTouchEnd). A
    // move to no place leaves MUI no speed to go by. Only after a real move: jellyfin-web's lyrics stop following the
    // song at any (lyrics.js v12.4, 236 to 238 and 251). (A menu that shut under the
    // finger shows its edge once more, fading out: the touchend alone opens it after a fast move to the right.)
    if (menuTouch === 2) {
        touchNowhere('touchmove');
    }
    touchNowhere('touchend');
    if (held && !W.applied['edge-swipe']) {
        applied('edge-swipe', 'let go of the side menu, held over the page after a Back swipe');
    }
}

FIXES['edge-swipe'] = function () {
    addStyle('.wcf-edge-swipe .MuiDrawer-root.MuiModal-root[aria-hidden="true"] { pointer-events: none; }');
    ruleOn('edge-swipe');
    var moved = function () { menuTouch = menuTouch && 2; };
    // On window, after MUI's own listener on the document, which marks a touch it follows (and a second finger's, going on
    // with the first). Any finger's touchend ends it, letMenuGo's too.
    window.addEventListener('touchstart', function (e) {
        if (e.defaultMuiPrevented && !menuTouch) {
            menuTouch = 1;
            document.addEventListener('touchmove', moved, { capture: true, passive: true, once: true });
        }
    }, { passive: true });
    document.addEventListener('touchend', function () { menuTouch = 0; }, { capture: true, passive: true });
    document.addEventListener('touchcancel', function () { attempt('a touch taken over', letMenuGo, []); }, true);
};
