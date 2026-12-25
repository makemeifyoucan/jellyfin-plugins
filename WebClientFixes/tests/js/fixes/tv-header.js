// ================================================================ tv-header (#8868)
'use strict';
const {
    appliedCount, checks, checksOf, jellyfinEvents, modeOf, reported, setup, test, throws, wait
} = require('../shared');

// jellyfin-web's layoutManager (layoutManager.js) on a TV (browser.tv): setLayout('') runs autoLayout(), which lays
// out for the TV with setLayout('tv', false) and announces it; back in the outer call, modern = !isLegacyLayout with
// '' (true), saved, announced again. The legacy app's header is hidden while modern is true. opts.fixed: a Jellyfin
// that keeps autoLayout's modern for Auto; opts.modernTv: one whose TV layout is a modern one (not legacy);
// opts.defaultLayout: what autoLayout picks (the TV's here; 'modern' in a computer's browser).
const LAYOUTS = ['auto', 'desktop', 'desktop-legacy', 'modern', 'mobile', 'mobile-legacy', 'tv'];
const fakeLayoutManager = (w, events, opts = {}) => {
    const legacy = new Set(opts.modernTv ? ['desktop-legacy', 'mobile-legacy'] : ['desktop-legacy', 'mobile-legacy', 'tv']);
    const mark = (lm, layout, selected) => { lm[layout] = layout === selected; w.document.documentElement.classList.toggle('layout-' + layout, layout === selected); };
    return {
        tv: false, mobile: false, desktop: false, modern: false,
        setLayout(layout = '', save = true) {
            const value = (!layout || layout === 'auto') ? '' : layout;
            const normalized = value.split('-')[0];
            if (!value) {
                this.autoLayout();
            } else {
                mark(this, 'mobile', normalized); mark(this, 'tv', normalized); mark(this, 'desktop', normalized);
            }
            if (value || !opts.fixed) { this.modern = !legacy.has(value); }
            if (value === 'modern') { mark(this, 'desktop', 'desktop'); }
            if (save) { w.localStorage.setItem('layout', value); }
            events.trigger(this, 'modechange');
        },
        getSavedLayout() { const s = w.localStorage.getItem('layout'); return s && LAYOUTS.includes(s) ? s : undefined; },
        autoLayout() { this.setLayout(opts.defaultLayout || 'tv', false); },
        init() { const saved = this.getSavedLayout(); if (saved) { this.setLayout(saved, false); } else { this.autoLayout(); } }
    };
};
// The page as jellyfin-web starts it: layoutManager lays out as its module loads (Events not yet on window), then
// jellyfin-web sets window.Events. seen: modern as each later modechange listener saw it (mouseManager's, say).
// save(): Settings › Display's Save, the field showing the saved layout ('' for Auto) unless another is chosen.
const tvSetup = async (query, opts = {}) => {
    const s = await setup(query, { before: win => { if (opts.saved) { win.localStorage.setItem('layout', opts.saved); } } });
    const events = jellyfinEvents(), jellyfinTrigger = events.trigger;
    const lm = fakeLayoutManager(s.w, events, opts);
    lm.init();
    const seen = [];
    events.on(lm, 'modechange', () => seen.push(lm.modern));
    s.w.Events = events;
    const save = async layout => { lm.setLayout(layout === undefined ? (lm.getSavedLayout() || '') : layout); await wait(20); };
    const hooked = () => s.w.Events.trigger !== jellyfinTrigger;
    return Object.assign(s, { events, lm, seen, save, hooked, count: () => appliedCount(s.w, 'tv-header') });
};
test('tv-header', async check => {
    const t = await tvSetup(['tv-header']);
    check('0.16 tv-header: the TV laid out as the page starts, header showing; Events hooked', t.lm.tv && !t.lm.modern && t.doc.documentElement.classList.contains('layout-tv') && t.hooked());
    await t.save();
    check('0.16 tv-header: Save on Auto: the TV layout stays legacy, so the header stays', t.lm.tv && t.lm.modern === false && t.count() === 1, JSON.stringify(t.lm));
    check('0.16 tv-header: ...put right before any listener saw the outer announcement', t.seen.join() === 'false,false', t.seen.join());
    check('0.16 tv-header: ...Auto still saved, and reported to the server', t.w.localStorage.getItem('layout') === '' && reported(t.posts).some(p => p.Fix === 'tv-header' && /Settings › Display/.test(p.Detail)), JSON.stringify(t.posts));
    await t.save();
    check('0.16 tv-header: every Save, not only the first', t.lm.modern === false && t.count() === 2);
});
test('tv-header', async check => {
    const t = await tvSetup([]);
    await t.save();
    check('0.16 tv-header: off: the header hidden after Save (the bug), Events left alone', t.lm.modern === true && t.count() === 0 && !t.hooked());
});
test('tv-header', async check => {
    const runs = await Promise.all([tvSetup(['tv-header'], { fixed: true }), tvSetup(['tv-header'], { modernTv: true }), tvSetup(['tv-header'], { saved: 'tv' })]);
    const [fixed, modernTv, chosen] = runs;
    await Promise.all(runs.map(t => t.save()));
    check('0.16 tv-header: a Jellyfin that keeps autoLayout\'s choice: nothing done', fixed.lm.modern === false && fixed.count() === 0);
    check('0.16 tv-header: a TV layout autoLayout itself announces as modern: left modern', modernTv.lm.tv && modernTv.lm.modern === true && modernTv.count() === 0);
    check('0.16 tv-header: TV chosen in the settings: Jellyfin keeps it legacy, nothing done', chosen.lm.modern === false && chosen.count() === 0 && chosen.seen.join() === 'false');
    await chosen.save('');
    check('0.16 tv-header: ...switched back to Auto: put right', chosen.lm.modern === false && chosen.count() === 1 && chosen.w.localStorage.getItem('layout') === '');
});
test('tv-header', async check => {
    // A computer's browser on Auto (autoLayout picks the modern layout): the bug can't happen, nothing is hooked.
    const desk = await tvSetup(['tv-header'], { defaultLayout: 'modern' });
    check('0.16 tv-header: not laid out for a TV, Auto saved: Events left alone', !desk.hooked());
    await desk.save();
    check('0.16 tv-header: ...and Save works as Jellyfin\'s', desk.lm.modern === true && desk.lm.desktop && !desk.lm.tv && desk.count() === 0);
    desk.w.close();
    // A TV with another layout chosen (laid out for a computer as it starts): switching to Auto brings the TV's.
    const tv = await tvSetup(['tv-header'], { saved: 'desktop-legacy' });
    check('0.16 tv-header: a TV with another layout chosen: hooked', tv.lm.desktop && !tv.lm.modern && tv.hooked());
    await tv.save('');
    check('0.16 tv-header: ...switched to Auto: the TV layout, header kept', tv.lm.tv && !tv.lm.desktop && tv.lm.modern === false && tv.count() === 1, JSON.stringify(tv.lm));
});
test('tv-header', async check => {
    // nowplaying-stop's guard and this fix share one wrapper of Events.trigger; each works without the other.
    const alone = await tvSetup(['tv-header']);
    const player = {};
    alone.events.on(player, 'playbackstop', () => { throw new TypeError('x is undefined'); });
    const threw = throws(() => alone.events.trigger(player, 'playbackstop', [{}]));
    check('0.16 tv-header alone: playbackstop goes to Jellyfin\'s own trigger (the error goes on)', threw);
    alone.w.close();
    const both = await tvSetup(['nowplaying-stop', 'tv-header'], { saved: '' });
    both.events.on(player, 'playbackstop', () => { throw new TypeError('x is undefined'); });
    let threwBoth = false;
    try { both.events.trigger(player, 'playbackstop', [{}]); } catch (e) { threwBoth = true; }
    await both.save();
    check('0.16 tv-header with nowplaying-stop: the stop contained, the header kept, one wrapper of Events.trigger', !threwBoth && appliedCount(both.w, 'nowplaying-stop') === 1 && both.lm.modern === false && both.count() === 1 && both.hooked());
    let otherThrew = false;
    both.events.on(player, 'timeupdate', () => { throw new Error('x'); });
    try { both.events.trigger(player, 'timeupdate'); } catch (e) { otherThrew = true; }
    check('0.16 tv-header with nowplaying-stop: other events dispatched as Jellyfin does', otherThrew);
});
test('tv-header', async check => {
    const runs = await Promise.all([tvSetup('f=&c=tv-header'), tvSetup('f=&c=tv-header', { fixed: true }), tvSetup('f=&c=tv-header', { saved: 'tv' }), tvSetup('f=&c=tv-header', { modernTv: true })]);
    const [bug, fixed, chosen, modernTv] = runs;
    await Promise.all(runs.map(t => t.save()));
    await wait(30);
    check('0.16 tv-header check: Jellyfin marking the TV layout modern: "bug" told, and put right at once', checksOf(bug) === 'tv-header:bug' && bug.lm.modern === false && bug.seen.join() === 'false,false' && bug.count() === 1, checksOf(bug));
    check('0.16 tv-header check: Jellyfin keeping it: a clean pass', checksOf(fixed) === 'tv-header:clean' && fixed.count() === 0, checksOf(fixed));
    check('0.16 tv-header check: TV chosen in the settings, or a TV layout autoLayout announces modern: nothing told', checks(chosen.posts).length === 0 && checks(modernTv.posts).length === 0, checksOf(chosen) + ' / ' + checksOf(modernTv));
    await fixed.save();
    await wait(30);
    check('0.16 tv-header check: a second clean Save within the hour isn\'t sent', checksOf(fixed) === 'tv-header:clean', checksOf(fixed));
});
test('tv-header', async check => {
    const t = await tvSetup('f=&w=tv-header');
    t.lm.setLayout(t.lm.getSavedLayout() || '');
    check('0.16 tv-header watch: Jellyfin\'s code runs as it is (its listeners see modern true)', t.lm.modern === true && t.seen.join() === 'false,true' && t.count() === 0);
    await Promise.resolve();
    check('0.16 tv-header watch: ...put right at the end of the step, before the next page is drawn', t.lm.modern === false && t.count() === 1 && modeOf(t.w, 'tv-header') === 'fix');
    await wait(30);
    check('0.16 tv-header watch: the bug told, and the fix is on here from then on', checksOf(t) === 'tv-header:bug', checksOf(t));
    await t.save();
    check('0.16 tv-header watch: ...repairing the next Save before its listeners', t.lm.modern === false && t.seen.slice(2).join() === 'false,false' && t.count() === 2, t.seen.join());
});
test('tv-header', async check => {
    const t = await tvSetup('f=&w=tv-header', { fixed: true });
    await t.save();
    await wait(30);
    check('0.16 tv-header watch: Jellyfin keeping the TV layout: nothing told or done', t.posts.length === 0 && t.lm.modern === false && t.count() === 0 && modeOf(t.w, 'tv-header') === 'watch');
});
