// ================================================================ next-episode-box (jellyfin-web #8977)
'use strict';
const { appliedCount, fakePm, handAnsweredXhr, htmlVideoPlayer, jellyfinEvents, otherPlayer, setup, test, wait } = require('../shared');

// An 11-minute episode with another queued, on jellyfin-web 12.4's video page, as far as the box goes: the segment
// manager asks for the segments as it starts and prompts at one of 3 s or more it is in (mediaSegmentManager.ts 59-85,
// 87-145), and the page shows the box at a prompt that runs to the end, or 30 s before the end (playback/video/index.js
// 649-701). at(...seconds): playback reaching each in turn; the result is where the box showed. o.action: what outros
// are set to (Ask to skip when not given); o.source: what its media source has; o.status: the answer's status.
const SECOND = 10000000, LENGTH = 660 * SECOND, SOURCE = '0a1b2c3d-0000-0000-0000-00000000e001';
const outro = (start, end = 660, more) => Object.assign({ Type: 'Outro', StartTicks: start * SECOND, EndTicks: end * SECOND }, more);
async function episode(fixes, segments, o = {}) {
    const events = jellyfinEvents(), player = o.player || htmlVideoPlayer();
    const action = o.action || 'AskToSkip';
    let now = 0, list = [], displayed = false, segment = null;
    const shown = [];
    const pm = fakePm({
        currentTime: () => now * 1000, duration: () => LENGTH, getCurrentPlayer: () => player,
        currentMediaSource: () => Object.assign({ Id: SOURCE.replace(/-/g, ''), HasSegments: true }, o.source),
        nextItem: () => Promise.resolve({ Id: 'e2' })
    });
    const { w } = await setup(fixes, { events, before: win => {
        win.XMLHttpRequest = handAnsweredXhr();
        if (o.action) { win.localStorage.setItem('user-segmentTypeAction__Outro', o.action); }
    } });
    events.on(pm, 'playbackstart', () => {});
    await wait(20);
    const ask = (id, answer, status = 200) => {
        const x = new w.XMLHttpRequest();
        x.open('GET', 'http://srv/MediaSegments/' + id + '?includeSegmentTypes=Outro');
        x.addEventListener('loadend', () => {
            const data = typeof x.responseText === 'string' ? JSON.parse(x.responseText) : x.responseText;
            list = x.status === 200 ? data.Items || [] : [];
        });
        x.done(status, JSON.stringify(answer));
    };
    if (action !== 'None') { ask(SOURCE, { Items: segments }, o.status); }
    const show = async () => {
        if (shown.length) { return; } // its currentUpNextDialog stays
        displayed = true;
        await pm.nextItem(player).then(() => { shown.push(now); }, () => {});
    };
    const at = async (...times) => {
        for (now of times) {
            const isIn = s => s && s.StartTicks <= now * SECOND && s.EndTicks > now * SECOND;
            segment = isIn(segment) ? segment : list.find(isIn); // it stays on the one it is in (mediaSegments.ts 25-29)
            if (segment && action === 'AskToSkip' && segment.EndTicks - segment.StartTicks >= 3 * SECOND && segment.EndTicks >= LENGTH) { await show(); }
            if (!displayed && now >= 630 && 660 - now >= 20) { await show(); }
        }
        return shown.join();
    };
    return { ask, at, count: () => appliedCount(w, 'next-episode-box'), failed: () => w.__webClientFixes.failed.join() };
}
const FIX = ['next-episode-box'], PLAYED = [600, 620, 629, 630, 631, 640, 644, 645, 646, 657, 659];

test('next-episode-box', async check => {
    const off = await episode([], [outro(645)]), on = await episode(FIX, [outro(645)]), both = await episode(['old-segments', ...FIX], [outro(645)]);
    const [a, b, c] = [await off.at(...PLAYED), await on.at(...PLAYED), await both.at(...PLAYED)];
    check('next-episode-box: off: the box comes before a short outro (the bug)', a === '630', a);
    check('next-episode-box: the box comes at the outro, once', b === '645' && on.count() === 1 && !on.failed(), b + ' ' + on.failed());
    check('next-episode-box: ...with old-segments on too, which parses the answer first', c === '645' && !both.failed(), c + ' ' + both.failed());
    const back = await episode(FIX, [outro(645)]);
    const again = await back.at(630, 635, 610, 630, 645);
    check('next-episode-box: gone back from the end and played on: still at the outro', again === '645' && !back.failed(), again);
});

test('next-episode-box', async check => {
    // Where the outro won't bring the box, and where it already came: as Jellyfin has it.
    const cases = [
        ['an outro longer than the timed box', [outro(620)], {}, '620'], ['no segments', [], {}, '630'],
        ['an outro under 3 s', [outro(657.5)], {}, '630'], ['an outro of 3 s', [outro(657)], {}, '657'],
        ['an outro that ends before the episode does', [outro(645, 655)], {}, '630'],
        ['two outros to the end, the first begun', [outro(620), outro(645)], {}, '620'],
        ['another outro over the start of the one to the end', [outro(620, 659), outro(645)], {}, '630'],
        ['two outros to the end, neither begun', [outro(645), outro(645.5)], {}, '645'], ['the same outro twice', [outro(645), outro(645)], {}, '645'],
        ['an outro under way, then a scene and the last one', [outro(600, 640), outro(645)], {}, '645'],
        ['a preview under way to the end, the outro in it', [outro(620, 660, { Type: 'Preview' }), outro(645)], {}, '620'],
        ['another outro just before the box', [outro(600, 629), outro(645)], {}, '645'],
        ['an intro alone', [outro(645, 660, { Type: 'Intro' })], {}, '630'],
        ['outros set to Skip', [outro(645)], { action: 'Skip' }, '630'], ['outros set to nothing', [outro(645)], { action: 'None' }, '630'],
        ['outros set to Ask to skip by hand', [outro(645)], { action: 'AskToSkip' }, '645'],
        ['another item\'s segments', [outro(645)], { source: { Id: 'ffff' } }, '630'],
        ['an item without segments, played after its own were known', [outro(645)], { source: { HasSegments: false } }, '630'],
        ['a refused request', [outro(645)], { status: 500 }, '630'],
        ['another plugin\'s player', [outro(645)], { player: otherPlayer() }, '630']
    ];
    for (const [name, segments, o, expected] of cases) {
        const p = await episode(FIX, segments, o), shown = await p.at(...PLAYED);
        check('next-episode-box: ' + name + ': the box at ' + expected + ' s', shown === expected && p.count() === (Number(expected) > 630 ? 1 : 0) && !p.failed(), shown + ' ' + p.count() + ' ' + p.failed());
    }
    const p = await episode(FIX, [outro(645)]);
    p.ask(SOURCE, { Items: null });
    const shown = await p.at(...PLAYED);
    check('next-episode-box: a later answer without a list: the first one forgotten', shown === '630' && !p.failed(), shown + ' ' + p.failed());
});
