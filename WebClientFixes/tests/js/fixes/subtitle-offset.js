// ================================================================ subtitle-offset (#3783)
'use strict';
const { appliedCount, appliedDetails, checks, checksOf, modeOf, setup, test } = require('../shared');

// jellyfin-web's subtitle offset (subtitlesync.js + template, the same in 12.z and master): init() builds a box and a
// range slider of -30..+30 s, then gives the slider its own updateOffset, which sets the slider's value (the browser
// clamps it) and hands that value to the player (setSubtitleOffset: s.offsets) and the box. Enter in the box hands
// the typed number to updateOffset; the video page's G and H (video/index.js onKeyDown: decrementOffset,
// incrementOffset, then update()) hand it the slider's value one step down or up. range: the slider's, for a
// Jellyfin that widened it (fixed).
const offsetUi = (s, range = [-30, 30]) => {
    const parent = s.doc.createElement('div');
    s.doc.body.appendChild(parent);
    parent.innerHTML = '<div class="subtitleSync"><div class="subtitleSyncContainer">'
        + '<div class="subtitleSyncTextField" contenteditable="true">0s</div>'
        + `<div class="sliderContainer"><input type="range" step="0.1" min="${range[0]}" max="${range[1]}" value="0" class="subtitleSyncSlider"></div>`
        + '</div></div>';
    const box = parent.querySelector('.subtitleSyncTextField'), slider = parent.querySelector('.subtitleSyncSlider');
    box.updateOffset = function (offset) { this.textContent = offset + 's'; };
    box.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            const m = /[-+]?\d+\.?\d*/g.exec(box.textContent);
            if (m) { slider.updateOffset(parseFloat(m[0])); }
            e.preventDefault();
        }
        e.stopPropagation();
    });
    const updateSubtitleOffset = () => {
        const value = parseFloat(slider.value);
        s.offsets.push(value);
        box.updateOffset(value);
    };
    slider.updateOffset = function (sliderValue) {
        this.value = sliderValue === undefined ? 0 : sliderValue;
        updateSubtitleOffset();
    };
    return { box, slider, update: offset => slider.updateOffset(parseFloat(slider.value) + offset) };
};
const offsetSetup = async (query, opts = {}) => {
    const s = await setup(query);
    s.offsets = [];
    s.ui = offsetUi(s, opts.range);
    s.doc.addEventListener('keydown', e => {
        if (e.code === 'KeyG') { s.ui.update(-s.ui.slider.step); }
        if (e.code === 'KeyH') { s.ui.update(+s.ui.slider.step); }
    });
    // The fix acts within Jellyfin's own call: nothing to wait for.
    s.type = text => {
        s.ui.box.textContent = text;
        s.ui.box.dispatchEvent(new s.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    };
    // G or H on the page (code 'KeyG', 'KeyH'), times times.
    s.key = (code, times = 1) => {
        for (let i = 0; i < times; i++) {
            s.doc.body.dispatchEvent(new s.w.KeyboardEvent('keydown', { code, key: code.slice(3).toLowerCase(), bubbles: true, cancelable: true }));
        }
    };
    s.last = () => s.offsets[s.offsets.length - 1];
    return s;
};
const near = (a, b) => Math.abs(a - b) < 1e-6;
test('subtitle-offset', async check => {
    const s = await offsetSetup(['subtitle-offset']);
    check('offset: Jellyfin\'s updateOffset is wrapped as the slider gets it', s.ui.slider.updateOffset.__wcfOffset === true && Object.prototype.hasOwnProperty.call(s.ui.slider, 'updateOffset'));
    s.type('45');
    check('offset: 45 s typed: the player gets 45, once, not 30', s.offsets.join() === '45' && s.ui.box.textContent === '45s' && s.ui.slider.value === '45', JSON.stringify(s.offsets) + ' ' + s.ui.box.textContent);
    check('offset: ...the slider stretched to hold it, and counted', s.ui.slider.max === '45' && s.ui.slider.min === '-30' && appliedCount(s.w, 'subtitle-offset') === 1 && /^subtitle offset 45 s kept \(the slider stops at -30\.\.30 s\)$/.test(appliedDetails(s.w, 'subtitle-offset')[0]), appliedDetails(s.w, 'subtitle-offset').join(' | '));
    s.type('-90.5');
    check('offset: -90.5 s typed: kept, slider stretched the other way', s.offsets.join() === '45,-90.5' && s.ui.slider.min === '-91' && appliedCount(s.w, 'subtitle-offset') === 2, JSON.stringify(s.offsets));
    s.type('12.3');
    s.type('40');
    check('offset: within the slider (stretched or not): left to Jellyfin alone', s.offsets.join() === '45,-90.5,12.3,40' && appliedCount(s.w, 'subtitle-offset') === 2, JSON.stringify(s.offsets));
    check('offset: fixing reports nothing', checks(s.posts).length === 0);
});
test('subtitle-offset', async check => {
    // G and H: the video page's shortcuts reach the slider through the same updateOffset, never through the box.
    const s = await offsetSetup(['subtitle-offset']);
    s.type('29.9');
    s.key('KeyH');
    check('offset keys: H from 29.9: 30, as Jellyfin has it (rounding, not beyond)', near(s.last(), 30) && s.ui.slider.max === '30' && !appliedCount(s.w, 'subtitle-offset'), JSON.stringify(s.offsets));
    s.key('KeyH');
    check('offset keys: H at 30: 30.1, the slider stretched, counted', near(s.last(), 30.1) && s.ui.slider.max === '31' && appliedCount(s.w, 'subtitle-offset') === 1, JSON.stringify(s.offsets) + ' ' + s.ui.slider.max);
    const before = s.offsets.length;
    s.key('KeyH', 10);
    check('offset keys: ten more: 31.1, one value each to the player, stretched once more at 31', s.offsets.length === before + 10 && near(s.last(), 31.1) && s.ui.slider.max === '32' && appliedCount(s.w, 'subtitle-offset') === 2, JSON.stringify(s.offsets.slice(before)) + ' ' + s.ui.slider.max);
    s.type('-30');
    s.key('KeyG');
    check('offset keys: G at -30: -30.1, stretched the other way', near(s.last(), -30.1) && s.ui.slider.min === '-31' && appliedCount(s.w, 'subtitle-offset') === 3, JSON.stringify(s.offsets.slice(-3)));
    check('offset keys: each time, Jellyfin\'s range named, not the one the fix stretched it to', appliedDetails(s.w, 'subtitle-offset').every(d => / \(the slider stops at -30\.\.30 s\)$/.test(d)), appliedDetails(s.w, 'subtitle-offset').join(' | '));
});
test('subtitle-offset', async check => {
    // A Jellyfin without the bug: its slider reaches further, and the fix leaves it as it is.
    const s = await offsetSetup(['subtitle-offset'], { range: [-600, 600] });
    s.type('45');
    s.key('KeyH');
    check('offset: Jellyfin\'s slider holding 45, then 45.1: left as it is, nothing counted', s.offsets[0] === 45 && near(s.last(), 45.1) && s.offsets.length === 2 && s.ui.slider.min === '-600' && s.ui.slider.max === '600' && !appliedCount(s.w, 'subtitle-offset'), JSON.stringify(s.offsets) + ' ' + s.ui.slider.min + '..' + s.ui.slider.max);
});
test('subtitle-offset', async check => {
    // Some 300 digits typed read as Infinity, which no slider holds: Jellyfin's own answer (the slider's default) stands.
    const digits = '9'.repeat(400);
    const fix = await offsetSetup(['subtitle-offset']);
    fix.type(digits);
    check('offset: a number too large to hold: Jellyfin\'s own answer, the slider left as it is', fix.offsets.join() === '0' && fix.ui.slider.max === '30' && !appliedCount(fix.w, 'subtitle-offset'), JSON.stringify(fix.offsets) + ' ' + fix.ui.slider.max);
    fix.w.close();
    const watch = await offsetSetup('f=&w=subtitle-offset');
    watch.type(digits);
    check('offset watch: a number too large to hold: not taken for the bug', watch.posts.length === 0 && modeOf(watch.w, 'subtitle-offset') === 'watch' && watch.offsets.join() === '0' && watch.ui.slider.max === '30', checksOf(watch) + ' ' + JSON.stringify(watch.offsets));
});
test('subtitle-offset', async check => {
    const s = await offsetSetup([]);
    s.type('45');
    check('offset: switched off: Jellyfin\'s 30 s stays', s.ui.box.textContent === '30s' && s.offsets.join() === '30');
    s.key('KeyH');
    check('offset: switched off: H at 30 stays at 30', s.offsets.join() === '30,30');
    check('offset: switched off: nothing hooked, nothing counted or reported', !Object.getOwnPropertyDescriptor(s.w.HTMLInputElement.prototype, 'updateOffset') && !s.ui.slider.updateOffset.__wcfOffset && !appliedCount(s.w, 'subtitle-offset') && s.posts.length === 0);
});
test('subtitle-offset', async check => {
    // Jellyfin builds the subtitle sync UI again for the next video page; other inputs given an updateOffset keep theirs.
    const s = await offsetSetup(['subtitle-offset']);
    s.ui = offsetUi(s);
    s.type('45');
    check('offset: a slider built later: wrapped too, 45 kept', s.ui.slider.updateOffset.__wcfOffset === true && s.offsets.join() === '45' && s.ui.slider.max === '45');
    const other = s.doc.createElement('input'), own = function () { return 'own'; };
    other.updateOffset = own;
    check('offset: another input\'s updateOffset: its own, as given', other.updateOffset === own && Object.prototype.hasOwnProperty.call(other, 'updateOffset'));
    check('offset: an input without one still has none', s.doc.createElement('input').updateOffset === undefined);
    const made = Object.create(s.w.HTMLInputElement.prototype);
    let threw = null;
    try { made.updateOffset = own; } catch (e) { threw = e; }
    check('offset: an object made from the input prototype: given its updateOffset, as a plain assignment would', !threw && made.updateOffset === own && Object.prototype.hasOwnProperty.call(made, 'updateOffset'), String(threw));
});
test('subtitle-offset', async check => {
    const s = await offsetSetup('f=&c=subtitle-offset');
    s.type('45');
    check('offset check: cut to 30: "bug", and set again with the slider stretched', checksOf(s) === 'subtitle-offset:bug' && s.ui.box.textContent === '45s' && s.ui.slider.max === '45' && appliedCount(s.w, 'subtitle-offset') === 1, checksOf(s));
    check('offset check: ...Jellyfin\'s own ran first (30), then the repair (45)', s.offsets.join() === '30,45', JSON.stringify(s.offsets));
    s.type('50');
    check('offset check: that slider repaired from then on, without Jellyfin\'s 30 first', s.offsets.join() === '30,45,50' && s.ui.slider.max === '50' && checksOf(s) === 'subtitle-offset:bug', JSON.stringify(s.offsets));
});
test('subtitle-offset', async check => {
    const s = await offsetSetup('f=&c=subtitle-offset', { range: [-600, 600] });
    s.type('45');
    check('offset check: Jellyfin\'s slider keeping 45: clean, nothing done', checksOf(s) === 'subtitle-offset:clean' && !appliedCount(s.w, 'subtitle-offset') && s.offsets.join() === '45' && s.ui.slider.max === '600', checksOf(s));
});
test('subtitle-offset', async check => {
    const s = await offsetSetup('f=&c=subtitle-offset');
    s.type('12.3');
    s.type('-30');
    s.type('30.04');
    s.type('29.9');
    s.key('KeyH');
    check('offset check: within 30 s, or past it by less than the slider rounds: nothing reported, nothing done', s.posts.length === 0 && !appliedCount(s.w, 'subtitle-offset') && s.offsets.length === 5, JSON.stringify(s.offsets) + ' ' + checksOf(s));
});
test('subtitle-offset', async check => {
    const s = await offsetSetup('f=&c=subtitle-offset');
    s.type('30');
    s.key('KeyH');
    check('offset check: H at 30 cut back: "bug", and 30.1 kept', checksOf(s) === 'subtitle-offset:bug' && near(s.last(), 30.1) && s.ui.slider.max === '31' && appliedCount(s.w, 'subtitle-offset') === 1, JSON.stringify(s.offsets) + ' ' + checksOf(s));
});
test('subtitle-offset', async check => {
    const s = await offsetSetup('f=&w=subtitle-offset');
    check('offset watch: the slider\'s updateOffset is wrapped, Jellyfin\'s running as it is', s.ui.slider.updateOffset.__wcfOffset === true);
    s.type('12.3');
    check('offset watch: within 30 s: Jellyfin alone, nothing told', s.offsets.join() === '12.3' && s.posts.length === 0);
    s.type('45');
    check('offset watch: cut to 30: told, the fix is on again, and this value kept', checksOf(s) === 'subtitle-offset:bug' && modeOf(s.w, 'subtitle-offset') === 'fix' && s.ui.box.textContent === '45s' && s.offsets.join() === '12.3,30,45', checksOf(s) + ' ' + JSON.stringify(s.offsets));
    s.key('KeyH');
    check('offset watch: from then on repaired before Jellyfin\'s runs: H gives 45.1 alone', near(s.last(), 45.1) && s.offsets.length === 4 && s.ui.slider.max === '46', JSON.stringify(s.offsets));
});
test('subtitle-offset', async check => {
    const s = await offsetSetup('f=&w=subtitle-offset', { range: [-600, 600] });
    s.type('45');
    check('offset watch: Jellyfin\'s slider keeping 45: nothing told, still watching', s.posts.length === 0 && modeOf(s.w, 'subtitle-offset') === 'watch' && s.offsets.join() === '45' && !appliedCount(s.w, 'subtitle-offset'));
});
test('subtitle-offset', async check => {
    // The fix failing on the slider (here its min, or its step, unreadable once Jellyfin has given it its
    // updateOffset): before Jellyfin's updateOffset (fixing) or after it (checking), the offset as Jellyfin sets it
    // (30), nothing thrown, the failure listed.
    const [fix, look] = await Promise.all([offsetSetup(['subtitle-offset']), offsetSetup('f=&c=subtitle-offset')]);
    Object.defineProperty(fix.ui.slider, 'min', { get: () => { throw new Error('no min'); }, configurable: true });
    Object.defineProperty(look.ui.slider, 'step', { get: () => { throw new Error('no step'); }, configurable: true });
    const run = s => { try { s.ui.slider.updateOffset(45); return null; } catch (e) { return e; } };
    const threw = [run(fix), run(look)];
    const failedOf = s => s.w.__webClientFixes.failed;
    check('offset: the fix failing before Jellyfin\'s updateOffset: Jellyfin\'s 30, nothing thrown, the failure listed', !threw[0] && fix.offsets.join() === '30' && failedOf(fix).includes('could not hook the subtitle offset: no min'), threw[0] + ' ' + fix.offsets.join() + ' ' + failedOf(fix).join(' | '));
    check('offset check: the fix failing after Jellyfin\'s updateOffset: Jellyfin\'s 30, nothing thrown or reported, the failure listed', !threw[1] && look.offsets.join() === '30' && !checks(look.posts).length && failedOf(look).includes('could not hook the subtitle offset: no step'), threw[1] + ' ' + look.offsets.join() + ' ' + failedOf(look).join(' | '));
});
test('subtitle-offset', async check => {
    // Checking: Jellyfin's own updateOffset failing as the fix runs it again on the widened slider (here its text
    // box), a step the fix takes: nothing thrown into Jellyfin's caller, the first answer kept, the failure listed.
    const look = await offsetSetup('f=&c=subtitle-offset');
    let calls = 0;
    look.ui.box.updateOffset = function (offset) { if (++calls === 2) { throw new Error('no box'); } this.textContent = offset + 's'; };
    let threw = null;
    try { look.ui.slider.updateOffset(45); } catch (e) { threw = e; }
    const failed = look.w.__webClientFixes.failed;
    check('offset check: Jellyfin\'s updateOffset failing when the fix runs it again: nothing thrown, the failure listed', !threw && look.offsets.join() === '30,45' && failed.join() === 'could not hook the subtitle offset: no box', String(threw) + ' ' + look.offsets.join() + ' ' + failed.join(' | '));
});
