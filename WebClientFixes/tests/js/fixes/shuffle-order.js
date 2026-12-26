// ================================================================ shuffle-order (#8617)
'use strict';
const {
    appliedCount, buggyPm, checks, fakePm, jellyfinEvents, logDetail, modeOf, setup, test, wait
} = require('../shared');

// The library Shuffle button with a filter on: play({ items: <the view, in order>, autoplay, queryOptions: { SortBy:
// ['Random'] } }), no shuffle: true. playbackManager is found when jellyfin-web subscribes to its events.
const viewItems = n => Array.from({ length: n }, (_, i) => ({ Id: 'm' + i, Type: 'Movie', IsFolder: false }));
const filteredShuffle = (items, extra = {}) => Object.assign({ items, autoplay: true, queryOptions: { ParentId: 'lib', Filters: 'IsUnplayed', SortBy: ['Random'] } }, extra);
test('shuffle-order', async check => {
    const ev = jellyfinEvents(), origOn = ev.on;
    const { w, posts } = await setup(['shuffle-order'], { events: ev });
    const pm = fakePm();
    w.Events.on(pm, 'playbackstart', () => {}); // a library page or the header subscribing
    check('0.15 shuffle: playbackManager found through Events.on, and Events.on given back', pm.play.__wcfShuffle === true && w.Events.on === origOn);
    check('0.15 shuffle: a browser: nothing left waiting for the Android app\'s window.NavigationHelper', Object.getOwnPropertyDescriptor(w, 'NavigationHelper') === undefined);
    const items = viewItems(20);
    pm.play(filteredShuffle(items));
    const played = pm.plays[0];
    check('0.15 shuffle: a filtered view\'s queue is shuffled: same items, another order, from the first', played.items.length === 20 && played.items.map(i => i.Id).sort().join() === items.map(i => i.Id).sort().join() && played.items.map(i => i.Id).join() !== items.map(i => i.Id).join() && played.startIndex === 0);
    check('0.15 shuffle: the view\'s own array is left as it was', items.map(i => i.Id).join() === viewItems(20).map(i => i.Id).join());
    check('0.15 shuffle: counted', appliedCount(w, 'shuffle-order') === 1 && /shuffled 20 items/.test(logDetail(w, 0)));
    pm.play(filteredShuffle(items, { shuffle: true }));
    pm.play({ items, autoplay: true });
    pm.play(filteredShuffle(viewItems(5).map(i => Object.assign(i, { Type: 'Series', IsFolder: true }))));
    check('0.15 shuffle: left alone: already shuffling, no random sort, folders', pm.plays[1].items === items && pm.plays[2].items === items && pm.plays[3].items[0].Id === 'm0' && appliedCount(w, 'shuffle-order') === 1);
    await wait(20);
    check('0.15 shuffle: nothing told the server beyond the count while simply on', !checks(posts).length);
});
test('shuffle-order', async check => {
    const pm = fakePm();
    const { w } = await setup(['shuffle-order'], { app: pm });
    await wait(20);
    check('0.15 shuffle: the Android app\'s playbackManager is used too', pm.play.__wcfShuffle === true);
});
test('shuffle-order', async check => {
    const ev = jellyfinEvents();
    const { w, posts } = await setup('f=&c=shuffle-order', { events: ev });
    const pm = fakePm();
    w.Events.on(pm, 'playbackstart', () => {});
    pm.play(filteredShuffle(viewItems(10)));
    pm.play(filteredShuffle(viewItems(10), { shuffle: true }));
    await wait(20);
    check('0.15 shuffle check: the view-order call is the bug, a random-sorted queue asking for shuffle a clean pass', checks(posts).includes('shuffle-order:bug') && checks(posts).includes('shuffle-order:clean'), checks(posts).join());
});
test('shuffle-order', async check => {
    const ev = jellyfinEvents();
    const { w } = await setup([], { events: ev });
    const pm = fakePm();
    w.Events.on(pm, 'playbackstart', () => {});
    const items = viewItems(10);
    pm.play(filteredShuffle(items));
    check('0.15 shuffle: off: the view order goes through (the bug the fix is for)', pm.plays[0].items === items && !pm.play.__wcfShuffle);
});
test('shuffle-order', async check => {
    // Play All in a filtered view the user sorted by Random (PlayAllButton.tsx): the same call with the view's
    // SortOrder. It plays the (random) order shown: neither shuffled again nor taken for the bug (bug review).
    const ev = jellyfinEvents();
    const { w, posts } = await setup('f=&w=shuffle-order', { events: ev });
    const pm = fakePm();
    w.Events.on(pm, 'playbackstart', () => {});
    const items = viewItems(10);
    pm.play({ items, autoplay: true, queryOptions: { ParentId: 'lib', Filters: 'IsUnplayed', SortBy: ['Random'], SortOrder: ['Ascending'] } });
    await wait(20);
    check('0.15 shuffle: Play All in a Random-sorted view: the order shown, not reported as the bug', pm.plays[0].items === items && !checks(posts).length && modeOf(w, 'shuffle-order') === 'watch', checks(posts).join());
    pm.play(filteredShuffle(items));
    await wait(20);
    check('0.15 shuffle watch: ...while Shuffle\'s call still is (and the fix is back on)', checks(posts).join() === 'shuffle-order:bug' && modeOf(w, 'shuffle-order') === 'fix', checks(posts).join());
});
test('shuffle-order', async check => {
    // Two fixes in one playbackManager method run in turn, the one hooked last first, as stacked wrappers would: in
    // the Android app, a Shuffle's play goes through shuffle-order (hooked after stale-player), whose shuffled queue
    // then goes through stale-player, which clears the leftover before it plays.
    const pm = buggyPm();
    const { w } = await setup(['stale-player', 'shuffle-order'], { app: pm });
    await wait(300);
    pm.play(filteredShuffle(viewItems(3)));
    const order = w.__webClientFixes.log.map(e => e.fix).join();
    check('shuffle with stale-player: the fix hooked last steps in first (the queue shuffled, then the leftover cleared before it plays)',
        order === 'shuffle-order,stale-player' && pm.plays.length === 1 && pm.plays[0].items.length === 3 && !pm.swallowed, order);
});
