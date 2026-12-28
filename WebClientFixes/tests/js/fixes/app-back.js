// ================================================================ app-back (not reported)
'use strict';
const { appliedCount, logDetail, setup, test, wait } = require('../shared');

// The Android app's Back: its NavigationPlugin.js (jellyfin-android 2.7.3), a class whose goBack goes back a page when
// jellyfin-web's appRouter.canGoBack says so (12.4: not on home, but always with a .dialogContainer in the page), else
// leaves the app. s.did: what Back did ('back', 'exit'). opts.home: the page is the home screen. opts.app: false in a
// browser. opts.late: the app's helper set after the script.
// MUI's menus (@mui/material 6.5.0): s.open(name) adds one on top of its ModalManager's stack, a .MuiModal-root on the
// body (at: before that menu's, as a kept menu that was in the page first). React hears a keydown on the body and hands
// it to the menu it was sent on: only the top one takes an Escape (stopping it there), and closes if it may (stuck: no
// onClose, the backup in progress). Closed, it is off the stack at once and MuiModal-hidden once it has faded out, 225
// ms on; a dialog (closeAfterTransition) is off the stack only then. s.closed(): the menus closed, in order. html: what
// a menu holds. swipe: MUI follows a touch on the side menu until a touchend ('fling': one fast enough to close it, when
// its onClose comes with the touchend).
async function backSetup(fixes, opts = {}) {
    const did = [], stack = [], closed = [], leaked = [];
    const s = await setup(fixes, {
        before: win => {
            const { document: doc } = win;
            if (opts.app !== false) { win.NativeInterface = {}; }
            const canGoBack = () => !opts.home || !!doc.querySelector('.dialogContainer');
            class NavigationPlugin {
                goBack() { did.push(canGoBack() ? 'back' : 'exit'); }
            }
            win.helper = new NavigationPlugin();
            if (!opts.late) { win.NavigationHelper = win.helper; }
            const off = menu => { if (stack.includes(menu)) { stack.splice(stack.indexOf(menu), 1); } };
            doc.body.addEventListener('keydown', e => {
                const top = stack[stack.length - 1];
                if (e.key !== 'Escape' || !top || e.target !== top.el) { return; }
                e.stopPropagation();
                if (top.stuck) { return; }
                closed.push(top.name);
                if (!top.dialog) { off(top); }
                win.setTimeout(() => { off(top); top.el.classList.add('MuiModal-hidden'); }, 225);
            });
            doc.addEventListener('touchend', e => stack.filter(m => m.swipe).forEach(m => {
                const fling = m.swipe === 'fling' && e.changedTouches.length === 1;
                m.swipe = null;
                if (fling) { // React applies it once the script has run (a microtask)
                    win.queueMicrotask(() => { if (stack.includes(m)) { closed.push(m.name); off(m); } });
                }
            }));
            doc.addEventListener('touchmove', () => leaked.push('touchmove')); // jellyfin-web's lyrics, which stop following the song
            win.addEventListener('keydown', e => leaked.push(e.key)); // jellyfin-web's keyboardNavigation
        }
    });
    const { w, doc } = s;
    if (opts.late) { w.NavigationHelper = w.helper; }
    s.open = (name, o = {}) => {
        const el = doc.createElement('div');
        el.className = 'MuiModal-root';
        el.innerHTML = o.html || '';
        doc.body.insertBefore(el, o.at ? stack.find(m => m.name === o.at).el : null);
        const menu = Object.assign({ name, el }, o);
        stack.push(menu);
        return menu;
    };
    s.closed = () => closed.join();
    s.back = () => w.NavigationHelper.goBack(); // as the app calls it (WebappFunctionChannel.kt)
    return Object.assign(s, { did, leaked });
}
test('app-back', async check => {
    const s = await backSetup(['app-back']);
    s.open('user');
    s.back();
    check('app-back: a menu open: Back closes it and stays on the page', s.closed() === 'user' && !s.did.length, s.closed() + ' ' + s.did.join());
    check('app-back: counted', appliedCount(s.w, 'app-back') === 1 && logDetail(s.w, 0) === 'closed the menu that was open');
    s.back();
    check('app-back: Back again at once, the menu still fading out: goes back a page, once', s.did.join() === 'back' && appliedCount(s.w, 'app-back') === 1, s.did.join());
    await wait(300);
    s.back();
    check('app-back: a closed menu kept in the page, hidden: Back as Jellyfin has it', s.did.join() === 'back,back' && appliedCount(s.w, 'app-back') === 1, s.did.join());
    check('app-back: no Escape of the fix\'s reaches jellyfin-web\'s own keys', !s.leaked.length, s.leaked.join());
});
test('app-back', async check => {
    const s = await backSetup(['app-back'], { home: true });
    s.open('drawer');
    s.back();
    check('app-back: on the home screen: the menu closes, the app stays', s.closed() === 'drawer' && !s.did.length, s.did.join());
    await wait(300);
    s.back();
    check('app-back: ...and with none open Back leaves the app, as before', s.did.join() === 'exit', s.did.join());
});
test('app-back', async check => {
    // A list opened in a dialog, then the dialog under it, while the list still fades out.
    const s = await backSetup(['app-back']);
    s.open('dialog', { dialog: true });
    s.open('list');
    s.back();
    check('app-back: a list open in a dialog: the list closes, the dialog stays', s.closed() === 'list' && !s.did.length, s.closed());
    s.back();
    check('app-back: ...Back again at once closes the dialog, not the page', s.closed() === 'list,dialog' && !s.did.length, s.closed() + ' ' + s.did.join());
    // The top one isn't always the last in the page: a kept menu stands where it was first made.
    const t = await backSetup(['app-back']);
    t.open('under');
    t.open('top', { at: 'under' });
    t.back();
    check('app-back: the menu on top closes, wherever it stands in the page', t.closed() === 'top' && !t.did.length, t.closed());
});
test('app-back', async check => {
    // The side menu while a touch at the screen's edge may be the start of its swipe (SwipeableDrawer.js, maybeSwiping):
    // MUI holds it open, its paper past the edge and deaf to taps until it is. Android takes a Back swipe over from the
    // page with a touchcancel, which MUI doesn't hear, so it is still held as the app calls Back; and jellyfin-web's
    // onClose for it is a toggle (AppLayout.tsx), which opens it.
    const s = await backSetup(['app-back']);
    s.open('side menu, at a swipe', { html: '<div class="MuiPaper-root MuiDrawer-paper" style="pointer-events: none"></div>' });
    s.back();
    check('app-back: a Back swipe from the side menu\'s edge: goes back a page, the menu left closed', s.did.join() === 'back' && !s.closed() && !appliedCount(s.w, 'app-back'), s.did.join() + ' ' + s.closed());
    const d = await backSetup(['app-back']);
    d.open('side menu', { html: '<div class="MuiPaper-root MuiDrawer-paper"></div>' });
    d.back();
    check('app-back: ...the side menu open: it closes', d.closed() === 'side menu' && !d.did.length, d.did.join());
    // The side menu open and a Back swipe on it: MUI goes on following that touch, whose end it never heard, and the next
    // drag on the page would pull the menu out again.
    const w = await backSetup(['app-back']);
    const side = w.open('side menu', { swipe: true, html: '<div class="MuiPaper-root MuiDrawer-paper"></div>' });
    w.back();
    check('app-back: a Back swipe on the open side menu: it closes, and MUI no longer follows the touch', w.closed() === 'side menu' && side.swipe === null && !w.did.length && !w.leaked.length, `${w.closed()} ${side.swipe} ${w.leaked}`);
    const f = await backSetup(['app-back']);
    f.open('side menu', { swipe: 'fling', html: '<div class="MuiPaper-root MuiDrawer-paper"></div>' });
    f.back();
    check('app-back: ...a fast one, which closes it as the touch ends: closed once, and the page stays', f.closed() === 'side menu' && !f.did.length && appliedCount(f.w, 'app-back') === 1, f.closed() + ' ' + f.did.join());
    // The dashboard's backup or restore in progress: no Escape closes it, and Back is the way off its page.
    const p = await backSetup(['app-back']);
    p.open('progress', { dialog: true, stuck: true, html: '<span class="MuiLinearProgress-root"></span>' });
    p.back();
    check('app-back: a dialog that only waits, which can\'t be closed: Back leaves its page, as before', p.did.join() === 'back' && !appliedCount(p.w, 'app-back'), p.did.join());
    // An older dialog of jellyfin-web's, over the menu that opened it: Jellyfin closes it itself (its history entry).
    const o = await backSetup(['app-back'], { home: true });
    o.open('user');
    o.doc.body.insertAdjacentHTML('beforeend', '<div class="dialogContainer"></div>');
    o.back();
    check('app-back: an older dialog open: Back as Jellyfin has it, the menu left alone', o.did.join() === 'back' && !o.closed() && !appliedCount(o.w, 'app-back'), o.did.join());
});
test('app-back', async check => {
    const s = await backSetup(['app-back'], { late: true });
    s.open('user');
    s.back();
    check('app-back: the app\'s helper set after the script: hooked', s.closed() === 'user' && !s.did.length, s.did.join());
    // The fix failing: Back still works, the failure listed.
    s.doc.querySelectorAll = () => { throw new Error('no page'); };
    s.back();
    delete s.doc.querySelectorAll;
    const failed = s.w.__webClientFixes.failed;
    check('app-back: the fix failing: Back as before, the failure listed', s.did.join() === 'back' && failed.join() === 'could not hook Back: no page', s.did.join() + ' ' + failed.join());
});
test('app-back', async check => {
    const off = await backSetup([]);
    off.open('user');
    off.back();
    check('app-back: off: Back leaves the page with the menu open (the bug)', off.did.join() === 'back' && !off.closed(), off.did.join());
    const browser = await backSetup(['app-back'], { app: false });
    browser.open('user');
    browser.back();
    check('app-back: not in the Android app: nothing installed', browser.did.join() === 'back' && !browser.closed(), browser.did.join());
});
