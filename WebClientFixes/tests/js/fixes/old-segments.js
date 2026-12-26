// ================================================================ old-segments (jellyfin-web PR 8588)
'use strict';
const { appliedCount, fakePm, jellyfinEvents, setup, test, wait } = require('../shared');

// Two episodes in a row in jellyfin-web 12.4, as far as segments go: its segment manager (mediaSegmentManager.ts 26-36,
// 87-145) asks for an item's segments at each start, keeps the list it has until one is answered, and skips a segment
// the time is in. The SDK's request is an XMLHttpRequest answered by hand (answer(i, segments): the i-th one asked), read
// as axios does on loadend: text parsed, anything else as it is; aborted, it fails and is never answered.
async function episodes(fixes) {
    const events = jellyfinEvents(), asked = [], seeks = [];
    const pm = fakePm();
    class XMLHttpRequest {
        constructor() { this.on = {}; this.status = 0; this.readyState = 1; }
        open(method, url) { this.url = url; }
        addEventListener(type, fn) { (this.on[type] = this.on[type] || []).push(fn); }
        get responseText() { return this.text; }
        abort() { this.aborted = true; this.fail(); }
        done(status, text) { if (this.aborted) { return; } this.readyState = 4; this.status = status; this.text = text; ['load', 'loadend'].forEach(t => (this.on[t] || []).forEach(fn => fn.call(this))); }
    }
    const { w } = await setup(fixes, { events, before: win => { win.XMLHttpRequest = XMLHttpRequest; } });
    const request = (url, then) => {
        const x = new w.XMLHttpRequest();
        x.open('GET', url);
        x.fail = () => { Promise.resolve().then(() => then(null)); };
        x.addEventListener('loadend', () => {
            let data = x.responseText;
            if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { /* the text, as axios leaves it */ } }
            then(x.status === 200 ? data : null);
        });
        asked.push(x);
        return x;
    };
    let segments = [];
    events.on(pm, 'playbackstart', (e, id) => request('http://srv/MediaSegments/' + id + '?includeSegmentTypes=Intro', data => { segments = (data && data.Items) || []; }));
    await wait(20);
    return {
        w, asked, seeks, request, failed: () => w.__webClientFixes.failed.join(), held: () => segments.length,
        start: id => events.trigger(pm, 'playbackstart', [id]),
        stop: () => events.trigger(pm, 'playbackstop', [{}]),
        time: t => { const s = segments.find(x => x.StartTicks <= t && x.EndTicks > t); if (s) { seeks.push(s.EndTicks); } },
        answer: (i, items) => asked[i].done(200, JSON.stringify({ Items: items, TotalRecordCount: items.length }))
    };
}
const INTRO = [{ Type: 'Intro', StartTicks: 0, EndTicks: 50 }], LATER = [{ Type: 'Intro', StartTicks: 60, EndTicks: 70 }];

test('old-segments', async check => {
    const watch = async fixes => {
        const p = await episodes(fixes);
        p.start('e1'); p.answer(0, INTRO); p.time(10);
        p.stop(); p.start('e2'); p.time(1);
        p.first = p.seeks.join();
        p.answer(1, LATER); p.time(2); p.time(65);
        return p;
    };
    const off = await watch([]), on = await watch(['old-segments']);
    check('old-segments: off: the next episode is skipped to where the last one\'s intro ended (the bug)', off.first === '50,50', off.first);
    check('old-segments: the next episode plays from its start', on.first === '50' && !on.failed(), on.first + ' ' + on.failed());
    check('old-segments: ...and its own intro is skipped', on.seeks.join() === '50,70' && appliedCount(on.w, 'old-segments') === 1, on.seeks.join());
    on.stop();
    check('old-segments: nothing counted at a stop with nothing after it', appliedCount(on.w, 'old-segments') === 1 && !on.held(), on.held());
});

test('old-segments', async check => {
    const late = async fixes => {
        const p = await episodes(fixes);
        p.start('e1'); p.stop(); p.start('e2');
        await wait(0);
        p.answer(1, LATER); p.answer(0, INTRO);
        p.time(1); p.time(65);
        return p;
    };
    const off = await late([]), on = await late(['old-segments']);
    check('old-segments: off: the last episode\'s segments, answered late, replace the new one\'s (the bug)', off.seeks.join() === '50', off.seeks.join());
    check('old-segments: such an answer never comes, and the new one\'s own intro is skipped', on.seeks.join() === '70' && !on.failed(), on.seeks.join() + ' ' + on.failed());
});

test('old-segments', async check => {
    // An episode passed over while it loads: Jellyfin has it start after the stop, and the next one with no stop between.
    const passed = async (fixes, answered) => {
        const p = await episodes(fixes);
        p.start('e1'); p.answer(0, []); p.stop();
        p.start('e2'); if (answered) { p.answer(1, INTRO); }
        p.start('e3'); await wait(0);
        p.time(1); p.answer(2, LATER); if (!answered) { p.answer(1, INTRO); }
        p.time(1); p.time(65);
        return p;
    };
    const [off, early, late] = await Promise.all([passed([], true), passed(['old-segments'], true), passed(['old-segments'])]);
    check('old-segments: off: an episode passed over while it loads leaves its segments to the next (the bug)', off.seeks.join() === '50,70', off.seeks.join());
    check('old-segments: such an episode\'s segments forgotten too, answered or not', early.seeks.join() === '70' && late.seeks.join() === '70' && !early.failed() && !late.failed(), early.seeks.join() + ' / ' + late.seeks.join());
});

test('old-segments', async check => {
    // Answers without a list, and other requests, as they came.
    const p = await episodes(['old-segments']);
    p.start('e1'); p.asked[0].done(500, 'oops'); p.stop();
    p.start('e2'); p.answer(1, []); p.stop();
    p.start('e3'); p.asked[2].done(200, '{"Items":null}'); p.stop();
    let other = null;
    p.request('http://srv/Items/e1', data => { other = data; }).done(200, '{"Items":[1]}');
    p.stop();
    check('old-segments: a refused, an empty, a missing list and another request: left alone', !appliedCount(p.w, 'old-segments') && other.Items.length === 1 && !p.held() && !p.failed(), p.failed());
    p.start('e4'); p.asked[4].done(200, '<html>');
    check('old-segments: an answer that isn\'t JSON: the text as it came, the failure listed', p.asked[4].responseText === '<html>' && /media segments/.test(p.failed()), p.failed());
});
