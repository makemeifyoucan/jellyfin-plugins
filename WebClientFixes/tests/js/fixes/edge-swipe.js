// ================================================================ edge-swipe (not reported)
'use strict';
const { appliedCount, checksOf, fixStyles, modeOf, setup, test, wait } = require('../shared');

// jellyfin-web's side menu on a phone: MUI's SwipeableDrawer (@mui/material 6.5.0, SwipeableDrawer.js), its three touch
// handlers on the document, line for line but for scrolling inside the menu; velocity in px/ms. The page is 400 px
// wide, the menu 240. onClose and onOpen are one toggle (AppLayout.tsx v12.4). s.down/move/up(x): a finger; s.taken(): the
// phone takes its touch over (touchcancel); s.tap(): a tap at 330 px, answering what it hit ('page', or 'menu' for the
// backdrop). s.menu(): 'open', 'shut' (hidden), 'held' (shown, not open) or 'fading', and how far out it is moved when not
// at its place. opts.fade: how long the menu takes to fade out, 195 ms unless given.
// A swipe undone (setPosition) leaves the backdrop a transition of all its styles, its visibility too: it takes taps for
// 225 ms after the menu is hidden.
// opts.fixed: a MUI that hears the touchcancel (its pull request #50294).
async function drawer(fixes, opts = {}) {
    let toggle, open = false, following = false, maybe = false, swiping = null, start, speed, last, at = 240, hiding = null, all = false, lingers = false;
    const s = await setup(fixes, {
        before: win => {
            const doc = win.document;
            doc.body.innerHTML = '<div class="MuiDrawer-root MuiModal-root MuiModal-hidden"><div class="MuiBackdrop-root"></div><div class="MuiPaper-root MuiDrawer-paper"></div></div>';
            const root = doc.body.firstChild, paper = root.lastChild;
            const place = x => { if (!Number.isNaN(x)) { at = x; } }; // no such transform: the style stays
            const render = () => {
                paper.style.pointerEvents = open ? '' : 'none';
                win.clearTimeout(hiding);
                hiding = null;
                if (open || maybe) {
                    root.classList.remove('MuiModal-hidden');
                } else if (!root.classList.contains('MuiModal-hidden')) {
                    at = 240; // MUI's Slide takes it off the page
                    hiding = win.setTimeout(() => {
                        hiding = null;
                        root.classList.add('MuiModal-hidden');
                        lingers = all;
                        win.setTimeout(() => { lingers = false; }, 225);
                    }, opts.fade || 195);
                }
            };
            toggle = () => { open = !open; maybe = open && maybe; at = open ? 0 : 240; render(); };
            const translate = x => Math.min(Math.max(open ? start - x : 240 + start - x, 0), 240);
            const end = x => {
                if (!following) { return; }
                following = maybe = false;
                render();
                const swiped = swiping;
                swiping = null;
                if (!swiped) { return; }
                const ratio = translate(x) / 240;
                if (open ? speed > 0.45 || ratio > 0.52 : speed < -0.45 || 1 - ratio > 0.52) { toggle(); } else { place(open ? 0 : 240); all = true; }
            };
            doc.addEventListener('touchstart', e => {
                const x = e.touches[0].pageX;
                if (!open && (x > 20 || (e.target !== doc.body && e.target !== paper))) { return; }
                start = x;
                if (!maybe) { maybe = true; render(); if (!open) { place(220); } speed = 0; last = null; following = true; }
            });
            doc.addEventListener('touchmove', e => {
                if (!following) { return; }
                const x = e.touches[0].pageX;
                if (swiping === null && Math.abs(x - start) > 3) { swiping = true; start = open ? x : x - 20; }
                if (!swiping) { return; }
                const to = translate(x), now = win.performance.now();
                if (!last) { last = { to, at: now + 1 }; }
                speed = speed * 0.4 + (to - last.to) / (now - last.at) * 0.6;
                last = { to, at: now };
                place(to);
            });
            doc.addEventListener('touchend', e => end(e.changedTouches[0].pageX));
            if (opts.fixed) { doc.addEventListener('touchcancel', () => { swiping = null; end(0); place(open ? 0 : 240); }); }
            render();
        }
    });
    const { w, doc } = s, root = doc.querySelector('.MuiDrawer-root');
    const hidden = () => root.classList.contains('MuiModal-hidden');
    // The fix's rule, which jsdom's cascade is too slow for: on with its class, while the paper is deaf.
    const ruled = () => doc.documentElement.classList.contains('wcf-edge-swipe') && fixStyles(doc).join().includes('.wcf-edge-swipe .MuiDrawer-root.MuiModal-root:has(> .MuiDrawer-paper[style*="pointer-events: none"]) { pointer-events: none; }');
    const covered = () => (!hidden() || lingers) && !(ruled() && root.lastChild.style.cssText.includes('pointer-events: none'));
    let target;
    const send = (type, x) => {
        const e = new w.Event(type, { bubbles: true });
        e.touches = type === 'touchend' ? [] : [{ pageX: x, clientY: 300 }];
        e.changedTouches = [{ pageX: x, clientY: 300 }];
        target.dispatchEvent(e);
    };
    s.down = x => { target = covered() ? root.firstChild : doc.body; send('touchstart', x); };
    s.move = x => send('touchmove', x);
    s.up = x => send('touchend', x);
    s.taken = () => send('touchcancel', 0);
    s.tap = () => {
        const hit = covered() ? 'menu' : 'page';
        s.down(330);
        s.up(330);
        if (hit === 'menu') { toggle(); }
        return hit;
    };
    s.menu = () => (open ? 'open' : hidden() ? 'shut' : hiding !== null ? 'fading' : 'held') + (at === (open ? 0 : 240) ? '' : ' at ' + at);
    s.toggle = toggle;
    s.swipe = async (...xs) => { s.down(xs[0]); for (const x of xs.slice(1)) { await wait(16); s.move(x); } await wait(16); };
    s.count = () => appliedCount(w, 'edge-swipe');
    return s;
}
// A Back swipe from the edge: a touch, one with slow moves, one fast to the right, one past half the menu.
const SWIPES = { 'a touch': [5], 'slow moves': [5, 6, 9, 12], 'fast moves': [5, 40, 90, 120], 'moves past half of it': [5, 60, 120, 180, 220] };
test('edge-swipe', async check => {
    for (const [name, xs] of Object.entries(SWIPES)) {
        const s = await drawer(['edge-swipe']);
        await s.swipe(...xs);
        s.taken();
        check(`edge-swipe: ${name} taken over for Back: the menu lets go, shut`, s.menu() === 'fading', s.menu());
        await wait(60);
        const hit = s.tap();
        check(`edge-swipe: ...a tap while it fades out reaches the page`, hit === 'page' && s.menu() === 'fading', hit + ' ' + s.menu());
        const later = [];
        for (let i = 0; i < 12; i++) { await wait(50); later.push(s.tap()); }
        check(`edge-swipe: ...and every one after it`, later.every(hit => hit === 'page') && s.menu() === 'shut' && s.count() === 1, later.join() + ' ' + s.menu());
        await s.swipe(...SWIPES['moves past half of it']);
        s.up(220);
        const tapped = s.tap();
        check(`edge-swipe: ...a swipe then opens the menu, which takes taps again`, tapped === 'menu' && s.count() === 1, tapped);
    }
});
test('edge-swipe', async check => {
    // The page Back goes to being drawn meanwhile holds the fade up.
    const slow = await drawer(['edge-swipe'], { fade: 800 });
    await slow.swipe(...SWIPES['a touch']);
    slow.taken();
    await wait(700);
    const late = slow.tap();
    check('edge-swipe: a slow fade: taps go through the menu to its end', late === 'page' && slow.menu() === 'fading', late + ' ' + slow.menu());
    const s = await drawer(['edge-swipe']);
    for (const [name, xs] of Object.entries({ 'a fast pull': [200, 150, 90, 40], 'a pull past half of it': [230, 180, 120, 60] })) {
        s.toggle();
        await s.swipe(...xs);
        s.taken();
        check(`edge-swipe: the menu open, ${name} taken over: it goes back to its place, open and taking taps`, s.menu() === 'open' && s.tap() === 'menu' && !s.count(), s.menu());
        await wait(300);
    }
    s.toggle();
    const closed = s.tap(), twice = s.tap();
    check('edge-swipe: two taps beside the open menu: it closes, and the second reaches the page', closed === 'menu' && twice === 'page' && s.menu() === 'fading', twice + ' ' + s.menu());
    await wait(300);
    s.down(5);
    s.up(5);
    const beside = s.tap();
    check('edge-swipe: a tap at the edge, then one on the page while the menu fades out: the page has it', beside === 'page' && s.menu() === 'fading', beside + ' ' + s.menu());
    await wait(300);
    s.taken();
    check('edge-swipe: a touch taken over with the menu hidden: nothing done', s.menu() === 'shut' && !s.count(), s.menu());
    s.doc.querySelector('.MuiDrawer-root').remove();
    s.taken();
    check('edge-swipe: ...or with no side menu on the page', !s.count() && !s.w.__webClientFixes.failed.length, s.w.__webClientFixes.failed.join());
    const off = await drawer([]);
    await off.swipe(...SWIPES['a touch']);
    off.taken();
    await wait(700);
    const held = off.menu(), hit = off.tap();
    check('edge-swipe: off: the menu stays held, and the next tap opens it (the bug)', /^held/.test(held) && hit === 'menu' && off.menu() === 'open', held + ' ' + off.menu());
});
test('edge-swipe', async check => {
    const swiped = async (mode, opts) => { const s = await drawer(mode, opts); await s.swipe(...SWIPES['slow moves']); s.taken(); return s; };
    for (const mode of ['c', 'w']) {
        const name = mode === 'c' ? 'check' : 'watch';
        const s = await swiped(mode + '=edge-swipe');
        await wait(500);
        check(`edge-swipe ${name}: Jellyfin's code runs first`, /^held/.test(s.menu()) && !checksOf(s), s.menu());
        await wait(150);
        check(`edge-swipe ${name}: the menu still held is the bug, and let go`, checksOf(s) === 'edge-swipe:bug' && s.menu() === 'fading' && s.count() === 1, checksOf(s) + ' ' + s.menu());
        await wait(400);
        await s.swipe(...SWIPES['a touch']);
        s.taken();
        await wait(900);
        check(`edge-swipe ${name}: ...and the next one too`, s.menu() === 'shut' && modeOf(s.w, 'edge-swipe') === (mode === 'c' ? 'check' : 'fix'), s.menu());
        const fixed = await swiped(mode + '=edge-swipe', { fixed: true });
        await wait(700);
        check(`edge-swipe ${name}: a Jellyfin that lets go by itself: ${mode === 'c' ? 'a clean pass' : 'nothing told'}`, checksOf(fixed) === (mode === 'c' ? 'edge-swipe:clean' : '') && !fixed.count(), checksOf(fixed));
    }
    const again = await swiped('c=edge-swipe');
    await wait(300);
    again.tap();
    await wait(700);
    check('edge-swipe check: a new touch before the look: nothing told', !checksOf(again), checksOf(again));
    const left = await swiped('c=edge-swipe');
    left.doc.querySelector('.MuiDrawer-root').remove();
    await wait(700);
    check('edge-swipe check: the menu gone with its page: nothing told', !checksOf(left), checksOf(left));
});
