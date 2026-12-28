// ================================================================== fix: app-back: not reported
//
// Android app: Back (the button or the side swipe) with one of the web client's newer menus open, such as the user
// menu, the side menu, a library's Sort or Filters or a dashboard dialog, goes back a page and leaves the menu open
// over it; on the home screen it closes the app. The app hands Back to NavigationHelper.goBack (its
// NavigationPlugin.js, v2.7.3, 8 to 15), which goes back whenever jellyfin-web's appRouter.canGoBack allows it, else
// leaves the app. canGoBack knows jellyfin-web's older dialogs alone (.dialogContainer, appRouter.js v12.4, 124 to
// 133), which put an entry in the history that Back takes; the menus made with MUI put none.
// Here Back is first handed to the menu on top, as the Escape that MUI closes it on. MUI (@mui/material 6.5.0,
// useModal.js, createHandleKeyDown) stops that Escape at the menu it holds for the top one and no other, so the menus
// showing are tried from the last in the page until one takes it, a menu still fading out after its close taking none.
// With none to take it, or an older dialog open (it is over the menu that opened it), Back does what it did.
// Not checked after upgrades: finding out would mean letting Back leave the page, or the app.
function tookEscape(menu) {
    var root = document.documentElement, taken = true;
    var passed = function (e) {
        taken = false;
        e.stopPropagation(); // not on to jellyfin-web's own keys (keyboardNavigation.js, on window)
    };
    root.addEventListener('keydown', passed);
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    root.removeEventListener('keydown', passed);
    return taken;
}

// Whether an Escape would close it. Not the side menu while MUI holds it open for a swipe that may be starting at the
// screen's edge, its paper deaf to taps (SwipeableDrawer.js, maybeSwiping): Android takes a Back swipe there over from
// the page with a touchcancel, which MUI doesn't hear, and jellyfin-web answers the Escape by opening the menu
// (AppLayout.tsx, onToggleDrawer). Nor the dashboard's backup or restore in progress (BackupProgressDialog.tsx,
// RestoreProgressDialog.tsx), which stops the Escape but stays, for good if the server doesn't come back.
function closesAtEscape(menu) {
    var side = menu.querySelector('.MuiDrawer-paper');
    return !(side && side.style.pointerEvents === 'none') && !menu.querySelector('.MuiLinearProgress-root');
}

// Whether a menu took this Back. MUI keeps a closed menu in the page, hidden once it has faded out.
function backToMenu() {
    if (!repairing('app-back') || document.querySelector('.dialogContainer')) {
        return false;
    }
    return Array.prototype.slice.call(document.querySelectorAll('.MuiModal-root:not(.MuiModal-hidden)'))
        .filter(closesAtEscape).reverse().some(tookEscape);
}

FIXES['app-back'] = function () {
    if (!androidApp()) {
        return;
    }
    whenSet('NavigationHelper', function (helper) {
        chainMethod(helper, 'goBack', function (goBack) {
            return function () {
                if (attempt('Back', backToMenu, [])) {
                    applied('app-back', 'closed the menu that was open');
                    return undefined;
                }
                return goBack.apply(this, arguments);
            };
        });
    });
};
