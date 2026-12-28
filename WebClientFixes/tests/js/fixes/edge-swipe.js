// ================================================================ edge-swipe (not reported)
'use strict';
const { appliedCount, fixStyles, setup, test, wait } = require('../shared');

// jellyfin-web's side menu on a phone: MUI's SwipeableDrawer (@mui/material 6.5.0, SwipeableDrawer.js), its three touch
// handlers on the document, but for scrolling inside the menu, mostly vertical touches and an open
// menu's wait for the finger to reach it (paperHit); velocity in px/ms. ModalManager.js marks the
// menu aria-hidden as it shuts. The page is 400 px wide, the menu 240. onClose and onOpen are one toggle (AppLayout.tsx
// v12.4). s.down/move/up(x): a finger; s.second(): another beside it; s.both(x, changed): two at once, in one event or (1)
// in one each; s.taken(): the phone takes the touch over
// (touchcancel); s.tap(): a tap at 330 px, answering what its click hit ('page', or 'menu' for the backdrop), which a
// browser looks up once the touch has ended. s.menu(): 'open', 'shut' (hidden), 'held' (shown, not open) or 'fading', and
// how far out it is moved when not at its place. s.moves: the touchmoves a listener of the page's own heard. A swipe
// undone (setPosition) leaves the backdrop a transition of all its styles, its visibility too: it takes taps for 225 ms
// after the menu is hidden.
async function drawer(fixes) {
    let toggle, open = false, following = false, maybe = false, swiping = null, start, speed, last, at = 240, hiding, swiped = false, lingers = false, late;
    const s = await setup(fixes, {
        before: win => {
            const doc = win.document;
            doc.body.innerHTML = '<div class="MuiDrawer-root MuiModal-root MuiModal-hidden"><div class="MuiBackdrop-root"></div><div class="MuiPaper-root MuiDrawer-paper"></div></div>';
            const root = doc.body.firstChild, paper = root.lastChild;
            const place = x => { if (!Number.isNaN(x)) { at = x; } }; // no such transform: the style stays
            const render = () => {
                paper.style.pointerEvents = open ? '' : 'none';
                if (open || maybe) { root.removeAttribute('aria-hidden'); } else { root.setAttribute('aria-hidden', 'true'); }
                win.clearTimeout(hiding);
                if (open || maybe) {
                    root.classList.remove('MuiModal-hidden');
                } else if (!root.classList.contains('MuiModal-hidden')) {
                    at = 240; // MUI's Slide takes it off the page
                    swiped = false;
                    hiding = win.setTimeout(() => {
                        root.classList.add('MuiModal-hidden');
                        lingers = swiped;
                        swiped = false;
                        win.clearTimeout(late);
                        late = win.setTimeout(() => { lingers = false; }, 225);
                    }, 195);
                }
            };
            toggle = () => { open = !open; maybe = open && maybe; at = open ? 0 : 240; render(); };
            const translate = x => Math.min(Math.max(open ? start - x : 240 + start - x, 0), 240);
            const end = x => {
                if (!following) { return; }
                following = maybe = false;
                render();
                const was = swiping;
                swiping = null;
                if (!was) { return; }
                const ratio = translate(x) / 240;
                if (open ? speed > 0.45 || ratio > 0.52 : speed < -0.45 || 1 - ratio > 0.52) { toggle(); } else { place(open ? 0 : 240); swiped = true; }
            };
            const follow = () => { // startMaybeSwiping
                if (maybe) { return; }
                maybe = following = true;
                render();
                if (!open) { place(220); }
                speed = 0;
                last = null;
            };
            doc.addEventListener('touchstart', e => {
                const x = e.touches[0].pageX;
                if (!open && (x > 20 || e.target !== doc.body)) { return; }
                e.defaultMuiPrevented = true;
                start = x;
                follow();
            });
            doc.addEventListener('touchmove', e => {
                if (!following) { return; }
                follow();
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
            render();
        }
    });
    const { w, doc } = s, root = doc.querySelector('.MuiDrawer-root');
    const hidden = () => root.classList.contains('MuiModal-hidden');
    // The fix's rule, which jsdom's cascade is too slow for: on with its class.
    const ruled = () => doc.documentElement.classList.contains('wcf-edge-swipe') && fixStyles(doc).join().includes('.wcf-edge-swipe .MuiDrawer-root.MuiModal-root[aria-hidden="true"] { pointer-events: none; }');
    const covered = () => (!hidden() || lingers) && !(ruled() && root.getAttribute('aria-hidden') === 'true');
    let target;
    const send = (type, x, fingers = 1, changed = 1) => {
        const e = new w.Event(type, { bubbles: true });
        e.touches = type === 'touchend' ? [] : Array(fingers).fill({ pageX: x, clientY: 300 });
        e.changedTouches = Array(changed).fill({ pageX: x, clientY: 300 });
        target.dispatchEvent(e);
    };
    s.moves = 0;
    doc.addEventListener('touchmove', () => { s.moves++; });
    s.down = x => { target = covered() ? root.firstChild : doc.body; send('touchstart', x); };
    s.both = (x, changed = 2) => { target = doc.body; send('touchstart', x, 2, changed); };
    s.move = x => send('touchmove', x);
    s.second = () => { target = doc.body; send('touchstart', 330, 2); };
    s.up = x => send('touchend', x);
    s.taken = () => send('touchcancel', 0);
    s.tap = () => {
        s.down(330);
        s.up(330);
        const hit = covered() ? 'menu' : 'page';
        if (hit === 'menu') { toggle(); }
        return hit;
    };
    s.menu = () => (open ? 'open' : hidden() ? 'shut' : root.getAttribute('aria-hidden') === 'true' ? 'fading' : 'held') + (at === (open ? 0 : 240) ? '' : ' at ' + at);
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
        check(`edge-swipe: ...and the page hears a move of the fix's only where it had one of the touch's`, s.moves === (xs.length > 1 ? xs.length : 0), s.moves);
        const before = s.moves;
        await s.swipe(330, 320, 300);
        s.taken();
        check(`edge-swipe: ...nor one at a later touch elsewhere, taken over too`, s.moves === before + 2, s.moves - before);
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
    const two = await drawer(['edge-swipe']);
    await two.swipe(...SWIPES['fast moves']);
    two.second();
    two.taken();
    check('edge-swipe: a second finger down before the phone takes over: the menu lets go, shut', two.menu() === 'fading', two.menu());
    const both = await drawer(['edge-swipe']);
    both.both(5);
    for (const x of [40, 90, 120]) { await wait(16); both.move(x); }
    both.taken();
    check('edge-swipe: two fingers down at once: the menu lets go, shut', both.menu() === 'fading', both.menu());
    // The menu opened by a swipe that ended, then two fingers at once on the page, each on an element of its own.
    await two.swipe(...SWIPES['fast moves']);
    two.up(120);
    two.toggle();
    await wait(600);
    const heard = two.moves;
    two.both(330, 1);
    two.both(330, 1);
    two.taken();
    check('edge-swipe: two fingers on the page after a swipe that ended: nothing sent', two.moves === heard, two.moves - heard);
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
    s.toggle();
    s.down(200);
    s.toggle();
    s.taken();
    check('edge-swipe: a touch taken over while the menu fades out: not counted', s.menu() === 'fading' && !s.count(), s.count());
    await wait(300);
    // A finger on the open menu as something else closes it, then taken over: MUI would go on following it.
    s.toggle();
    s.down(200);
    s.toggle();
    await wait(300);
    s.taken();
    await s.swipe(330, 300, 250);
    check('edge-swipe: ...or one that began on the menu before it shut: a drag on the page leaves the menu shut', s.menu() === 'shut' && !s.count(), s.menu());
    s.up(250);
    s.taken();
    check('edge-swipe: a touch taken over with the menu hidden: nothing done', s.menu() === 'shut' && !s.count(), s.menu());
    s.doc.querySelector('.MuiDrawer-root').remove();
    s.taken();
    check('edge-swipe: ...or with no side menu on the page', !s.count() && !s.w.__webClientFixes.failed.length, s.w.__webClientFixes.failed.join());
    const off = await drawer([]);
    await off.swipe(...SWIPES['a touch']);
    off.taken();
    await wait(300);
    const held = off.menu(), hit = off.tap();
    check('edge-swipe: off: the menu stays held, and the next tap opens it (the bug)', /^held/.test(held) && hit === 'menu' && off.menu() === 'open', held + ' ' + off.menu());
});
