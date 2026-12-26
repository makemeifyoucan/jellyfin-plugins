// ================================================================ tv-guide-scroll (#5705)
'use strict';
const { appliedCount, checks, checksOf, modeOf, reported, setup, sleep, test, wait } = require('../shared');

// lib/scroller (index.js) as the guide's vertical scroller uses it, written as there: ensureSizeInfo measures the
// frame as the slider's clientHeight (opts.fixed: the frame's offsetHeight, as before 10.9); each scroller's own
// getPos, getCenterPosition (which asks self.getPos) and slideTo, with the TV layout's one limit (never above the
// top); and the prototype's to (which asks this.getPos), toStart, toCenter and toEnd. Scrolling by transform
// (Chromium, Tizen) or, with opts.native, natively (webOS), where the frame's scrollTop stops at both ends as a
// browser's does. getPos keeps its last answer in .answered, so a check can tell Jellyfin's own answer went back.
const scrollerPrototype = {
    to(location, item, immediate) {
        if (typeof item === 'boolean') { immediate = item; item = undefined; }
        if (item === undefined) { this.slideTo(this._pos[location], immediate); return; }
        const itemPos = this.getPos(item);
        if (itemPos) { this.slideTo(itemPos[location], immediate, itemPos); }
    },
    toStart(item, immediate) { this.to('start', item, immediate); },
    toEnd(item, immediate) { this.to('end', item, immediate); },
    toCenter(item, immediate) { this.to('center', item, immediate); }
};
const scrollerMethods = Object.assign({}, scrollerPrototype);
const within = (n, a, b) => Math.min(Math.max(n, Math.min(a, b)), Math.max(a, b));
const guideScroller = (frame, slider, opts) => {
    const transform = !opts.native;
    const pos = { start: 0, center: 0, end: 0, cur: 0, dest: 0 };
    let requiresReflow = true, frameSize = 0;
    const ensureSizeInfo = () => {
        if (requiresReflow) {
            requiresReflow = false;
            frameSize = opts.fixed ? frame.offsetHeight : slider.clientHeight;
            pos.end = Math.max(Math.max(slider.offsetHeight, slider.scrollHeight) - frameSize, 0);
        }
    };
    const self = Object.assign(Object.create(scrollerPrototype), {
        _pos: pos,
        reload() { requiresReflow = true; ensureSizeInfo(); },
        getScrollEventName: () => (transform ? 'scrollanimate' : 'scroll'),
        getScrollSlider: () => slider,
        getScrollPosition: () => (transform ? pos.cur : frame.scrollTop),
        slideTo(newPos, immediate, fullItemPos) {
            ensureSizeInfo();
            newPos = Math.max(newPos, pos.start); // layoutManager.tv: within(newPos, pos.start)
            if (!transform) { frame.scrollTop = newPos; return; }
            // skipSlideToWhenVisible: the guide's data-skipfocuswhenvisible
            if (!immediate && fullItemPos && fullItemPos.isVisible) { return; }
            pos.dest = pos.cur = newPos;
        },
        getPos(item) {
            const slideeOffset = (transform ? slider : frame).getBoundingClientRect(), itemOffset = item.getBoundingClientRect();
            let offset = itemOffset.top - slideeOffset.top;
            const size = itemOffset.height;
            if (!transform) { offset += frame.scrollTop; }
            ensureSizeInfo();
            const isVisible = offset >= pos.cur && offset + size <= pos.cur + frameSize;
            return (self.answered = { start: offset, center: offset - (frameSize / 2) + (size / 2), end: offset - frameSize + size, size, isVisible });
        },
        getCenterPosition(item) { ensureSizeInfo(); const p = self.getPos(item); return within(p.center, p.start, p.end); }
    });
    self.reload();
    return self;
};
// The TV layout's Live TV guide as jellyfin-web 12.4 builds it (tvguide.template.html): an emby-scroller frame
// (.guideVerticalScroller) around a slider as tall as all its rows (.programContainer is align-items: flex-start),
// each row a channel button and a programme cell. Sizes as a 1280x720 page measured them live: a 448 px frame whose
// last 300 px are its padding (livetv.scss's 15em, room to scroll the last rows up), 59 px rows, 24 channels (a
// 1421 px slider). emby-scroller's prototype is shared by every emby-scroller on the page; its
// toCenter hands over to the element's scroller. guide.js's onScrollerFocus is the scroller's captured focus
// listener: after an Up or Down it calls toCenter(the programme cell or button, true). opts: rows, pad (the frame's
// bottom padding), layout ('tv'), rtl, native, fixed.
const ROW = 59, FRAME_TOP = 160;
const guideSetup = async (query, opts = {}) => {
    const s = await setup(query);
    const doc = s.doc, rows = opts.rows || 24, content = rows * ROW + 5; // + the program grid's padding and a border
    const PAD = opts.pad === undefined ? 300 : opts.pad;
    let frameH = 448, scrollTop = 0, lastFocusDirection = null; // resize() changes the frame's height
    doc.documentElement.classList.add('layout-' + (opts.layout || 'tv'));
    if (opts.rtl) { doc.documentElement.setAttribute('dir', 'rtl'); }
    const proto = Object.create(s.w.HTMLDivElement.prototype);
    const jellyfinToCenter = function (elem, immediate) { proto.calls++; if (this.scroller) { this.scroller.toCenter(elem, immediate); } };
    Object.assign(proto, { toCenter: jellyfinToCenter, calls: 0 });
    const el = Object.setPrototypeOf(doc.createElement('div'), proto);
    el.className = 'guideVerticalScroller flex flex-grow programContainer guideScroller emby-scroller';
    el.innerHTML = '<div class="scrollSlider flex flex-grow flex-direction-row"><div class="channelsContainer"><div class="channelList"></div></div>' +
        '<div class="programGrid scrollX guideScroller flex-grow focuscontainer-right"></div></div>';
    for (let i = 0; i < rows; i++) {
        el.querySelector('.channelList').insertAdjacentHTML('beforeend', `<button type="button" class="guide-channelHeaderCell" data-row="${i}">${i + 1}</button>`);
        el.querySelector('.programGrid').insertAdjacentHTML('beforeend', `<div class="channelPrograms channelPrograms-tv"><button type="button" class="programCell" data-row="${i}">News</button></div>`);
    }
    el.style.paddingBottom = PAD + 'px';
    doc.body.appendChild(el);
    const slider = el.querySelector('.scrollSlider');
    Object.defineProperties(el, {
        clientHeight: { get: () => frameH, configurable: true },
        offsetHeight: { get: () => frameH, configurable: true },
        scrollHeight: { get: () => Math.max(content + PAD, frameH), configurable: true },
        scrollTop: { get: () => scrollTop, set: v => { scrollTop = Math.min(Math.max(Math.round(v), 0), Math.max(content + PAD - frameH, 0)); }, configurable: true }
    });
    ['clientHeight', 'offsetHeight', 'scrollHeight'].forEach(p => Object.defineProperty(slider, p, { get: () => content, configurable: true }));
    // emby-scroller's attachedCallback makes the element's scroller (a new one each time the element is attached)
    const newScroller = () => guideScroller(el, slider, opts);
    el.scroller = newScroller();
    const at = () => el.scroller.getScrollPosition();
    const rect = (top, height) => ({ top, bottom: top + height, height, left: 0, right: 1280, width: 1280, x: 0, y: top });
    el.getBoundingClientRect = () => rect(FRAME_TOP, frameH);
    slider.getBoundingClientRect = () => rect(FRAME_TOP - at(), content);
    el.querySelectorAll('[data-row]').forEach(cell => { cell.getBoundingClientRect = () => rect(FRAME_TOP - at() + Number(cell.dataset.row) * ROW, ROW); });
    el.addEventListener('focus', e => {
        const programCell = e.target.closest('.programCell');
        if (lastFocusDirection === 'up' || lastFocusDirection === 'down') {
            const verticalScroller = e.target.closest('.guideVerticalScroller');
            if (verticalScroller) { verticalScroller.toCenter(programCell || e.target.closest('button'), true); }
        }
    }, { capture: true, passive: true });
    const cell = (row, kind = '.programCell') => el.querySelector(`${kind}[data-row="${row}"]`);
    // Where the focused row shows in the frame: in view, and centred (its middle within a pixel of the frame's).
    const view = () => {
        const row = Number(doc.activeElement.dataset.row), top = row * ROW - at();
        return { row, top: Math.round(top), inView: top >= -1 && top + ROW <= frameH + 1, centred: Math.abs(top + ROW / 2 - frameH / 2) <= 1 };
    };
    const focus = (row, kind) => { lastFocusDirection = null; cell(row, kind).focus(); };
    // Up or Down n times, as guide.js moves the focus to the next row's cell of the same kind: the views after each.
    // Each press is a task of its own, as a remote's are (so the blocks running alongside keep their timing).
    const press = async (dir, n = 1) => {
        const seen = [];
        for (let i = 0; i < n; i++) {
            const f = doc.activeElement;
            const next = cell(Number(f.dataset.row) + (dir === 'down' ? 1 : -1), f.classList.contains('programCell') ? '.programCell' : '.guide-channelHeaderCell');
            if (!next) { break; }
            lastFocusDirection = dir;
            next.focus();
            seen.push(view());
            await sleep(0);
        }
        return seen;
    };
    const list = seen => seen.map(v => `${v.row}:${v.top}${v.inView ? '' : '!'}`).join(' ');
    // Whether getPos gave back Jellyfin's own answer for a row (its very object, untouched).
    const ownAnswer = row => el.scroller.getPos(cell(row)) === el.scroller.answered;
    return Object.assign(s, { el, proto, jellyfinToCenter, newScroller, cell, view, focus, press, list, at, ownAnswer, resize: h => { frameH = h; }, count: () => appliedCount(s.w, 'tv-guide-scroll') });
};
const guideHooked = el => !!(el.scroller && el.scroller.getPos && el.scroller.getPos.__wcfGuide);
test('tv-guide-scroll', async check => {
    const t = await guideSetup(['tv-guide-scroll']);
    t.focus(0);
    await t.press('down');
    const getPos = t.el.scroller.getPos;
    await t.press('down', 10);
    check('0.17 tv-guide-scroll: the guide\'s scroller hooked once, however often the focus moves in it', guideHooked(t.el) && t.el.scroller.getPos === getPos);
    // The guide attached again: emby-scroller makes it a new scroller, hooked as the focus next moves in the guide.
    t.el.scroller = t.newScroller();
    const after = await t.press('down');
    check('tv-guide-scroll: a new scroller for the guide hooked at the next press, and the row centred', guideHooked(t.el) && after[0].inView && after[0].centred, t.list(after));
});
test('tv-guide-scroll', async check => {
    const t = await guideSetup(['tv-guide-scroll']);
    t.focus(0);
    const down = await t.press('down', 20);
    check('tv-guide-scroll: 20 Downs through 24 channels: the focused row always in view', down.length === 20 && down.every(v => v.inView), t.list(down));
    check('tv-guide-scroll: ...the first rows where they are (no scroll due), centred from the 5th on', down.slice(0, 3).every(v => v.top === v.row * ROW) && down.slice(3).every(v => v.centred), t.list(down));
    check('tv-guide-scroll: ...Jellyfin\'s own toCenter every time, its getPos corrected where it would have scrolled elsewhere (17 rows)', t.count() === 17 && t.proto.calls === 20, t.count() + ' ' + t.proto.calls);
    check('tv-guide-scroll: ...only this scroller\'s getPos wrapped; emby-scroller\'s and the scroller\'s prototypes untouched',
        guideHooked(t.el) && Object.prototype.hasOwnProperty.call(t.el.scroller, 'getPos') && !Object.prototype.hasOwnProperty.call(t.el, 'toCenter') && t.proto.toCenter === t.jellyfinToCenter &&
        Object.keys(scrollerMethods).every(k => scrollerPrototype[k] === scrollerMethods[k] && !Object.prototype.hasOwnProperty.call(t.el.scroller, k)));
    await wait(20);
    check('tv-guide-scroll: ...reported to the server (the first at once), with where it scrolled', t.posts.length === 1 && reported(t.posts)[0].Fix === 'tv-guide-scroll' &&
        reported(t.posts)[0].Detail === 'centred the focused row (236-295 px) in the guide at 42 px, where Jellyfin would have scrolled to 0 px', JSON.stringify(t.posts.map(p => p.body)));
    const up = await t.press('up', 10);
    check('tv-guide-scroll: Up: centred too', up.length === 10 && up.every(v => v.inView && v.centred), t.list(up));
    t.focus(0, '.guide-channelHeaderCell');
    const channels = await t.press('down', 12);
    check('tv-guide-scroll: Down on the channel buttons: in view, centred from the 5th', channels.every(v => v.inView) && channels.slice(3).every(v => v.centred), t.list(channels));
    t.resize(600);
    const taller = await t.press('down');
    check('tv-guide-scroll: the frame measured at each press: a guide grown to 600 px centres in 600', taller[0].inView && Math.abs(taller[0].top + ROW / 2 - 300) <= 1, t.list(taller));
    t.resize(448);
    // A toCenter without immediate (none in 12.4's guide) skips a row already in view, judged on the real frame.
    t.focus(12);
    await t.press('down');
    const before = t.at();
    t.el.toCenter(t.cell(14), false);
    check('tv-guide-scroll: a non-immediate toCenter leaves a row the frame shows where it is', t.at() === before);
    t.el.toCenter(t.cell(22), false);
    check('tv-guide-scroll: ...and scrolls to one it doesn\'t show (which Jellyfin\'s frame size counted as in view)', Math.abs(t.at() - (22 * ROW - 224 + ROW / 2)) < 1, String(t.at()));
    // toEnd, toStart and getCenterPosition ask the same getPos (none of them on 12.4's guide): on the frame's height.
    const counted = t.count();
    t.el.scroller.toEnd(t.cell(20), true);
    check('tv-guide-scroll: toEnd puts the row at the frame\'s bottom', Math.abs(t.at() - (21 * ROW - 448)) < 1, String(t.at()));
    t.el.scroller.toStart(t.cell(10), true);
    check('tv-guide-scroll: toStart, which no frame size changes, puts it at the top', t.at() === 10 * ROW, String(t.at()));
    const centre = t.el.scroller.getCenterPosition(t.cell(16));
    check('tv-guide-scroll: getCenterPosition: where the row is centred', Math.abs(centre - (16 * ROW + ROW / 2 - 224)) < 1, String(centre));
    // jellyfin-web's getPos reads its scroller as self, never this: asked on its own, the answer is corrected too.
    const getPos = t.el.scroller.getPos, alone = getPos(t.cell(16));
    check('tv-guide-scroll: getPos asked without its scroller as this: corrected all the same', Math.abs(alone.center - (16 * ROW + ROW / 2 - 224)) < 1, JSON.stringify(alone));
    check('tv-guide-scroll: ...none of those counted as a step-in (only the guide\'s toCenter at an Up or Down is)', t.count() === counted, t.count() + ' ' + counted);
});
test('tv-guide-scroll', async check => {
    // Off: the bug as the live check saw it (frame 448 px, slider 1421 px).
    const t = await guideSetup([]);
    t.focus(0);
    const down = await t.press('down', 20);
    check('tv-guide-scroll off: the focused row leaves the guide from the 7th row on, as measured live', down.slice(0, 6).every(v => v.inView) && down.slice(6).every(v => !v.inView) && down[11].top === 681 && down[19].top === 681, t.list(down));
    check('tv-guide-scroll off: ...the scroller left alone', !guideHooked(t.el) && !Object.prototype.hasOwnProperty.call(t.el, 'toCenter') && t.proto.calls === 20 && t.count() === 0);
    t.el.scroller.toEnd(t.cell(20), true);
    const centre = t.el.scroller.getCenterPosition(t.cell(16));
    check('tv-guide-scroll off: ...Jellyfin\'s toEnd leaves the row below the frame, its getCenterPosition short', t.at() === 0 && Math.abs(centre - (16 * ROW + ROW / 2 - 1421 / 2)) < 1, t.at() + ' ' + centre);
});
test('tv-guide-scroll', async check => {
    // webOS scrolls natively: the same centring, and the browser stops at the end.
    const runs = await Promise.all([guideSetup(['tv-guide-scroll'], { native: true }), guideSetup([], { native: true })]);
    const [on, off] = runs;
    runs.forEach(t => t.focus(0));
    const fixed = await on.press('down', 23), buggy = await off.press('down', 23);
    check('tv-guide-scroll native: every row in view and centred, the last one too (the frame\'s padding is room to scroll)', fixed.every(v => v.inView) && fixed.slice(3).every(v => v.centred) && on.at() === Math.round(23 * ROW + ROW / 2 - 224), on.list(fixed) + ' at ' + on.at());
    check('tv-guide-scroll native, off: the focused row leaves the guide from the 7th row', buggy.slice(6, 20).every(v => !v.inView), off.list(buggy));
});
test('tv-guide-scroll', async check => {
    // A Jellyfin that measures the frame (as before 10.9): its own toCenter centres every row; nothing done.
    const t = await guideSetup(['tv-guide-scroll'], { fixed: true });
    t.focus(0);
    const down = await t.press('down', 20);
    check('tv-guide-scroll: a Jellyfin without the bug: Jellyfin\'s toCenter every time, nothing counted', down.every(v => v.inView) && down.slice(3).every(v => v.centred) && t.proto.calls === 20 && t.count() === 0, t.list(down));
    check('tv-guide-scroll: ...its getPos answer given back untouched (the scroller hooked all the same)', guideHooked(t.el) && t.ownAnswer(22) && t.ownAnswer(2) && t.count() === 0);
});
test('tv-guide-scroll', async check => {
    const t = await guideSetup(['tv-guide-scroll']);
    // Another emby-scroller (a home row) focused in the TV layout: not hooked, and Jellyfin's toCenter as it is.
    const row = Object.setPrototypeOf(t.doc.createElement('div'), t.proto);
    row.className = 'emby-scroller';
    row.innerHTML = '<div class="scrollSlider"><button type="button" class="card">Film</button></div>';
    let handed = 0;
    row.scroller = { toCenter() { handed++; }, getPos: () => ({ start: 0, center: 0, end: 0, size: 10, isVisible: true }) };
    t.doc.body.appendChild(row);
    row.querySelector('.card').focus();
    row.toCenter(row.querySelector('.card'), true);
    check('tv-guide-scroll: other emby-scrollers left alone', !guideHooked(row) && !Object.prototype.hasOwnProperty.call(row, 'toCenter') && handed === 1 && t.proto.toCenter === t.jellyfinToCenter);
    // The layout changed away from TV after the guide was hooked: Jellyfin's own answer, and its scroll.
    t.focus(0);
    t.doc.documentElement.classList.replace('layout-tv', 'layout-desktop');
    t.el.toCenter(t.cell(12), true);
    check('tv-guide-scroll: hooked, then out of the TV layout: Jellyfin\'s own getPos answer and scroll', guideHooked(t.el) && t.at() === 27 && t.ownAnswer(12) && t.count() === 0, String(t.at()));
    t.w.close();
    // Not the TV layout: the guide's scroller isn't hooked. A right-to-left layout, or a scroller that isn't the one
    // 12.4 has: Jellyfin's own answer, and nothing breaks.
    const runs = await Promise.all([guideSetup(['tv-guide-scroll'], { layout: 'desktop' }), guideSetup(['tv-guide-scroll'], { rtl: true }), guideSetup(['tv-guide-scroll'])]);
    const [desk, rtl, other] = runs;
    desk.focus(3);
    check('tv-guide-scroll: desktop layout: not hooked', !guideHooked(desk.el));
    rtl.focus(0);
    await rtl.press('down', 12);
    check('tv-guide-scroll: right to left: Jellyfin\'s own getPos answer', rtl.proto.calls === 12 && rtl.ownAnswer(12) && rtl.count() === 0);
    let otherCalls = 0;
    other.el.scroller = { toCenter() { otherCalls++; }, getScrollPosition: () => 0 };
    other.focus(0);
    await other.press('down', 12);
    check('tv-guide-scroll: a scroller without getPos: Jellyfin\'s own toCenter, no error', otherCalls === 12 && other.count() === 0);
});
test('tv-guide-scroll', async check => {
    const runs = await Promise.all([guideSetup('f=&c=tv-guide-scroll'), guideSetup('f=&c=tv-guide-scroll', { fixed: true }), guideSetup('f=&c=tv-guide-scroll', { rows: 12 }),
        guideSetup('f=&c=tv-guide-scroll', { rows: 12, native: true, pad: 0 })]);
    const [bug, fixed, short, shortNative] = runs;
    runs.forEach(t => t.focus(0));
    const first = await bug.press('down', 6);
    check('tv-guide-scroll check: rows Jellyfin would keep on screen: nothing told, still centred', checks(bug.posts).length === 0 && first.every(v => v.inView) && first.slice(3).every(v => v.centred), checksOf(bug));
    const rest = await bug.press('down', 14);
    check('tv-guide-scroll check: Jellyfin leaving a row off screen: "bug" told once, every row centred', checksOf(bug) === 'tv-guide-scroll:bug' && rest.every(v => v.inView && v.centred) && bug.count() === 17, checksOf(bug));
    const fine = await fixed.press('down', 20);
    check('tv-guide-scroll check: Jellyfin centring by itself: one clean pass (at most one an hour), nothing done', checksOf(fixed) === 'tv-guide-scroll:clean' && fine.every(v => v.inView && v.centred || v.row < 4) && fixed.count() === 0 && fixed.ownAnswer(12), checksOf(fixed));
    const shorter = await short.press('down', 11);
    check('tv-guide-scroll check: 12 channels, which Jellyfin keeps on screen off centre: nothing told, centred', checks(short.posts).length === 0 && shorter.every(v => v.inView) && shorter.slice(3).every(v => v.centred) && short.count() > 0, checksOf(short) + ' ' + short.list(shorter));
    const toEnd = await shortNative.press('down', 11);
    check('tv-guide-scroll check: ...scrolled natively without the bottom padding, the last rows, where both stop at the guide\'s end: no clean pass', checks(shortNative.posts).length === 0 && toEnd.every(v => v.inView) && shortNative.at() === 12 * ROW + 5 - 448, checksOf(shortNative) + ' ' + shortNative.list(toEnd));
});
test('tv-guide-scroll', async check => {
    const runs = await Promise.all([guideSetup('f=&w=tv-guide-scroll'), guideSetup('f=&w=tv-guide-scroll', { fixed: true })]);
    const [bug, fixed] = runs;
    runs.forEach(t => t.focus(0));
    const first = await bug.press('down', 6);
    check('tv-guide-scroll watch: Jellyfin\'s own getPos answer while rows stay on screen (the guide left at the top)', first.every(v => v.inView) && bug.at() === 0 && bug.proto.calls === 6 && bug.count() === 0 && checks(bug.posts).length === 0 && guideHooked(bug.el) && bug.ownAnswer(3));
    const seventh = await bug.press('down');
    check('tv-guide-scroll watch: the 7th row, which Jellyfin would leave off screen: told, the fix on here, the row centred', checksOf(bug) === 'tv-guide-scroll:bug' && modeOf(bug.w, 'tv-guide-scroll') === 'fix' && seventh[0].inView && seventh[0].centred && bug.count() === 1, checksOf(bug) + ' ' + bug.list(seventh));
    const rest = await bug.press('down', 13);
    check('tv-guide-scroll watch: ...and every row after it', rest.every(v => v.inView && v.centred) && bug.count() === 14, bug.list(rest));
    const fine = await fixed.press('down', 20);
    check('tv-guide-scroll watch: Jellyfin centring by itself: nothing told or done', fixed.posts.length === 0 && fine.every(v => v.inView) && fixed.count() === 0 && fixed.proto.calls === 20 && modeOf(fixed.w, 'tv-guide-scroll') === 'watch' && fixed.ownAnswer(12));
});
test('tv-guide-scroll', async check => {
    // Other callers of the scroller's getPos (none on 12.4's guide), outside the focus event of an Up or Down: the
    // corrected answer, neither judged nor counted. toStart's target doesn't depend on the frame size, so Jellyfin's
    // own toStart is right; judged as a centring, it would look like the bug.
    const runs = await Promise.all([guideSetup('f=&w=tv-guide-scroll'), guideSetup('f=&c=tv-guide-scroll'), guideSetup(['tv-guide-scroll'])]);
    const [watch, checked, fixed] = runs;
    runs.forEach(t => t.focus(0));
    await Promise.all(runs.map(t => t.press('down', 3)));
    runs.forEach(t => t.el.scroller.toStart(t.cell(15), true));
    check('tv-guide-scroll watch: toStart(row 15): the row at the top, nothing told, still watching',
        watch.at() === 15 * ROW && watch.posts.length === 0 && modeOf(watch.w, 'tv-guide-scroll') === 'watch' && watch.count() === 0, watch.at() + ' ' + checksOf(watch));
    check('tv-guide-scroll check: toStart(row 15): the row at the top, nothing told or counted', checked.at() === 15 * ROW && checks(checked.posts).length === 0 && checked.count() === 0, checked.at() + ' ' + checksOf(checked) + ' ' + checked.count());
    const centre = fixed.el.scroller.getCenterPosition(fixed.cell(15));
    fixed.el.toCenter(fixed.cell(18), true);
    check('tv-guide-scroll: getCenterPosition, toStart and a toCenter outside a focus event: corrected, nothing counted',
        Math.abs(centre - (15 * ROW + ROW / 2 - 224)) < 1 && Math.abs(fixed.at() - (18 * ROW + ROW / 2 - 224)) < 1 && fixed.count() === 0, centre + ' ' + fixed.at() + ' ' + fixed.count());
    const [w, c, f] = await Promise.all([watch.press('down', 4), checked.press('down', 4), fixed.press('down')]);
    check('tv-guide-scroll: ...the Ups and Downs after them judged and counted as before (watching and checking, the bug at the 7th row; on, a step-in at the 5th)',
        checksOf(watch) === 'tv-guide-scroll:bug' && modeOf(watch.w, 'tv-guide-scroll') === 'fix' && w[3].inView && w[3].centred &&
        checksOf(checked) === 'tv-guide-scroll:bug' && c[3].centred && f[0].centred && fixed.count() === 1,
        [checks(watch.posts), watch.list(w), checks(checked.posts), checked.list(c), fixed.list(f), fixed.count()].join(' | '));
});
