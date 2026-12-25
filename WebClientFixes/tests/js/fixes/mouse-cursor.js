// ================================================================ mouse-cursor (jellyfin-web #8716)
'use strict';
const { appliedCount, cases, checksOf, jellyfinEvents, modeOf, setup, test, wait } = require('../shared');

// The video page hides the pointer with its controls (body.mouseIdle) and triggers SHOW_VIDEO_OSD; jellyfin-web's
// mouseManager shows it on a mouse move only outside the phone layout. opts.fixed: a Jellyfin that does in every layout.
const cursor = async (fixes, opts = {}) => {
    const events = jellyfinEvents();
    const s = await setup(fixes, {
        hash: '#/video',
        before: win => {
            win.document.documentElement.classList.add(opts.layout || 'layout-mobile');
            win.Events = events;
            if (opts.fixed) { // mouseManager's onPointerMove, which notes the first move only
                let moves = 0;
                win.document.addEventListener('pointermove', () => { if (moves++) { win.document.body.classList.remove('mouseIdle'); } });
            }
        }
    });
    let x = 100;
    const move = async (type = 'mouse', dx = 50) => {
        x += dx;
        const e = new s.w.MouseEvent('pointermove', { bubbles: true, screenX: x, screenY: 300 });
        Object.defineProperty(e, 'pointerType', { value: type });
        s.doc.body.dispatchEvent(e);
        await wait(10);
    };
    const osd = shown => events.trigger(s.doc, 'SHOW_VIDEO_OSD', [shown]);
    const hide = () => { s.doc.body.classList.add('mouseIdle'); osd(false); }; // hideOsd
    const hidden = () => s.doc.body.classList.contains('mouseIdle');
    const count = () => appliedCount(s.w, 'mouse-cursor');
    return Object.assign(s, { events, move, osd, hide, hidden, count });
};
test('mouse-cursor', async check => {
    const c = await cursor(['mouse-cursor']);
    c.hide();
    await c.move(); // the first move only notes where the mouse is, as mouseManager does
    await c.move('mouse', 5);
    check('0.15 mouse-cursor: a first move, and one under 10 px, don\'t count', c.hidden() && c.count() === 0);
    await c.move();
    check('0.15 mouse-cursor: the mouse moving shows the pointer again', !c.hidden() && c.count() === 1);
    c.osd(false); // the controls fade again: Jellyfin, counting it hidden, doesn't hide it
    check('0.15 mouse-cursor: hidden again with the controls', c.hidden());
    await c.move();
    check('0.15 mouse-cursor: ...and shown by the next move', !c.hidden() && c.count() === 2);
    c.doc.body.classList.add('mouseIdle'); // hidden, but not by the controls fading
    await c.move();
    check('0.15 mouse-cursor: not listening once it was looked at, until the controls fade again', c.hidden() && c.count() === 2);
});
test('mouse-cursor', async check => {
    const c = await cursor(['mouse-cursor']);
    c.hide();
    await c.move('touch');
    await c.move('touch');
    await c.move('pen');
    await c.move('pen');
    check('0.15 mouse-cursor: touch and pens left alone', c.hidden() && c.count() === 0);
});
test('mouse-cursor', async check => {
    const c = await cursor(['mouse-cursor'], { layout: 'layout-desktop' });
    c.hide();
    await c.move();
    await c.move();
    check('0.15 mouse-cursor: desktop layout (Jellyfin\'s own mouseManager there): not listening', c.hidden() && c.count() === 0);
    c.doc.documentElement.classList.replace('layout-desktop', 'layout-mobile');
    c.hide();
    await c.move(); // the first move it hears only notes where the mouse is
    await c.move();
    check('0.15 mouse-cursor: switched to the phone layout, the controls fading: listening from then', !c.hidden() && c.count() === 1);
    c.doc.documentElement.classList.replace('layout-mobile', 'layout-desktop');
    c.hide();
    await c.move();
    await c.move();
    check('0.15 mouse-cursor: ...and back to the desktop layout: not any more', c.hidden() && c.count() === 1);
});
test('mouse-cursor', async check => {
    // The controls fading, then the mouse moving twice (the first move only notes where it is).
    await cases(check, cursor, async c => { c.hide(); await c.move(); await c.move(); }, [
        ['0.15 mouse-cursor: off: the pointer stays hidden (the bug)', [[]], c => c.hidden() && c.count() === 0],
        ['0.15 mouse-cursor check: the pointer staying hidden is the bug (and repaired)', ['f=&c=mouse-cursor'], c => checksOf(c) === 'mouse-cursor:bug' && !c.hidden()],
        ['0.15 mouse-cursor check: Jellyfin showing it is a clean pass', ['f=&c=mouse-cursor', { fixed: true }], c => checksOf(c) === 'mouse-cursor:clean' && c.count() === 0],
        ['0.15 mouse-cursor check: the desktop layout tells nothing', ['f=&c=mouse-cursor', { layout: 'layout-desktop' }], c => c.posts.length === 0],
        ['0.15 mouse-cursor watch: the bug reported, the fix back on, the pointer shown', ['f=&w=mouse-cursor'], c => checksOf(c) === 'mouse-cursor:bug' && modeOf(c.w, 'mouse-cursor') === 'fix' && !c.hidden() && c.count() === 1]
    ]);
});
test('mouse-cursor', async check => {
    const c = await cursor(['mouse-cursor'], { fixed: true });
    c.hide();
    await c.move();
    await c.move();
    c.osd(false);
    check('0.15 mouse-cursor: Jellyfin showing it itself: not counted, and not hidden again by the fix', !c.hidden() && c.count() === 0);
});
