// ================================================================ random-sort (#8892)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, libraryPage, modeOf, playedC, test, viewDefaults, viewKey, wait
} = require('../shared');

// On the library page (libraryPage, in the shared helpers).
const byRandom = Object.assign(viewDefaults(), { SortBy: ['Random'] });
// Each page to library X's movies, sorted by Random there.
const toRandom = (...pages) => Promise.all(pages.map(async p => {
    await p.go('X', 'movies');
    await p.sort({ SortBy: ['Random'] });
}));
test('random-sort', async check => {
    const p = await libraryPage(['random-sort']);
    await toRandom(p);
    const first = p.last(), firstC = first.replace('c', 'c*');
    check('0.19 random-sort: sorted by Random: fetched, a shuffle', p.fetches.join() === 'X Random' && p.shows.join() === 'spinner,' + first && first !== 'abcdef', p.shows.join());
    await p.step(() => p.userData(playedC));
    check('0.19 random-sort: a track change (UserDataChanged): Jellyfin marks it stale, but it is not fetched again: the same order, c marked played in it', !p.fetches.length && p.last() === firstC && p.client.invalidations.length === 1, `${p.fetches} ${p.shows}`);
    check('0.19 random-sort: ...counted once', appliedCount(p.w, 'random-sort') === 1 && appliedDetails(p.w, 'random-sort')[0] === 'movies: kept the random order Jellyfin would have fetched again', appliedDetails(p.w, 'random-sort').join());
    await p.step(() => p.userData(playedC));
    check('0.19 random-sort: a second mark within the second (Jellyfin\'s two handlers): kept, not counted again', !p.fetches.length && p.last() === firstC && appliedCount(p.w, 'random-sort') === 1);
    p.tick(2000);
    await p.step(() => p.client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] }));
    check('0.19 random-sort: the card\'s Favourite button marking it stale (again): kept', !p.fetches.length && appliedCount(p.w, 'random-sort') === 2, `${p.fetches} ${appliedCount(p.w, 'random-sort')}`);
    await p.go();
    p.tick(61000);
    await p.go('X', 'movies');
    check('0.19 random-sort: back to it over a minute later (Back from an item): the same order, not fetched', p.last() === firstC && !p.fetches.includes('X Random') && appliedCount(p.w, 'random-sort') === 3 &&
        appliedDetails(p.w, 'random-sort')[2] === 'movies: kept the random order on coming back to it', `${p.fetches} ${p.shows}`);
    await p.step(() => { p.refresh(); p.tick(100); });
    const second = p.last();
    check('0.19 random-sort: REFRESH_NEEDED (an item deleted or edited): fetched anew, a new shuffle, not counted', p.fetches.join() === 'X Random' && second !== firstC && second.includes('c*') && appliedCount(p.w, 'random-sort') === 3, `${p.fetches} ${p.shows}`);
    p.tick(2000);
    await p.step(() => p.userData([{ ItemId: 'a', Played: true, PlaybackPositionTicks: 0, Key: 'a' }]));
    check('0.19 random-sort: ...and that shuffle kept in turn', !p.fetches.length && p.last() === second.replace('a', 'a*') && appliedCount(p.w, 'random-sort') === 4, `${p.fetches} ${p.shows}`);
    await p.sort({ StartIndex: 100 });
    check('0.19 random-sort: page 2: fetched', p.fetches.join() === 'X Random page 2');
    await p.sort({ StartIndex: 0 });
    check('0.19 random-sort: back to page 1: its order, from the cache', !p.fetches.length && p.last() === second.replace('a', 'a*'), p.shows.join());
    await p.sort({ SortBy: ['SortName'] });
    check('0.19 random-sort: sorted by name: fetched; the view\'s Random answers dropped', p.fetches.join() === 'X SortName' && p.last() === 'a*bc*def' && !p.randomQueries('X').length, `${p.fetches} ${p.shows} ${p.randomQueries('X').length}`);
    await p.sort({ SortBy: ['Random'] });
    check('0.19 random-sort: Random again: a new shuffle, as on a first visit', p.fetches.join() === 'X Random' && p.shows[0] === 'spinner' && p.last() !== second.replace('a', 'a*'), `${p.fetches} ${p.shows}`);
    check('0.19 random-sort: on: nothing reported', !checks(p.posts).length);
});
test('random-sort', async check => {
    const p = await libraryPage([]);
    await toRandom(p);
    const first = p.last();
    await p.step(() => p.userData(playedC));
    check('0.19 random-sort: off: a track change: fetched again, in a new order (the bug the fix is for)', p.fetches.join() === 'X Random' && p.last() !== first.replace('c', 'c*'), `${p.fetches} ${p.shows}`);
    await p.go();
    p.tick(61000);
    await p.go('X', 'movies');
    check('0.19 random-sort: off: back to it over a minute later: fetched again', p.fetches.includes('X Random') && !checks(p.posts).length && appliedCount(p.w, 'random-sort') === 0, p.fetches.join());
});
test('random-sort', async check => {
    // Checking 12.4: a track change, and (another page) coming back to it with no track change.
    const [marked, back] = await Promise.all([libraryPage('f=&c=random-sort'), libraryPage('f=&c=random-sort')]);
    await toRandom(marked, back);
    const first = marked.last();
    await marked.step(() => marked.userData(playedC));
    check('0.19 random-sort check: a track change: the bug, reported once, and kept as when on', checksOf(marked) === 'random-sort:bug' && !marked.fetches.length && marked.last() === first.replace('c', 'c*') && appliedCount(marked.w, 'random-sort') === 1, `${checks(marked.posts)} ${marked.fetches}`);
    const order = back.last();
    await back.go();
    back.tick(61000);
    await back.go('X', 'movies');
    check('0.19 random-sort check: coming back over a minute later: the bug, and kept', checksOf(back) === 'random-sort:bug' && !back.fetches.includes('X Random') && back.last() === order && appliedCount(back.w, 'random-sort') === 1, `${checks(back.posts)} ${back.fetches}`);
});
test('random-sort', async check => {
    // Checking a Jellyfin that keeps Random views itself (a staleTime 'static' of its own), and one whose handler
    // leaves them alone: clean passes, nothing counted.
    const [own, alone] = await Promise.all([libraryPage('f=&c=random-sort', { jellyfinStatic: true }), libraryPage('f=&c=random-sort', { skipRandom: true })]);
    await toRandom(own, alone);
    await Promise.all([own, alone].map(p => p.step(() => p.userData(playedC))));
    check('0.19 random-sort check: a Jellyfin that keeps it with a staleTime \'static\' of its own: a clean pass', checksOf(own) === 'random-sort:clean' && !own.fetches.length && appliedCount(own.w, 'random-sort') === 0, checksOf(own));
    check('0.19 random-sort check: one whose handler leaves it alone: nothing yet (1.5 s to mark it)', !checks(alone.posts).length);
    await wait(1600);
    check('0.19 random-sort check: ...then a clean pass', checksOf(alone) === 'random-sort:clean' && !alone.fetches.length && appliedCount(alone.w, 'random-sort') === 0, checksOf(alone));
});
test('random-sort', async check => {
    const [buggy, fixed] = await Promise.all([libraryPage('f=&w=random-sort'), libraryPage('f=&w=random-sort', { jellyfinStatic: true })]);
    await toRandom(buggy, fixed);
    await Promise.all([buggy, fixed].map(p => p.step(() => p.userData(playedC))));
    check('0.19 random-sort watch: 12.4: fetched again as Jellyfin does, the bug reported, the fix back on', buggy.fetches.join() === 'X Random' && checksOf(buggy) === 'random-sort:bug' && modeOf(buggy.w, 'random-sort') === 'fix', `${buggy.fetches} ${checks(buggy.posts)}`);
    const order = buggy.last();
    buggy.tick(2000);
    await buggy.step(() => buggy.userData([{ ItemId: 'a', Played: true, Key: 'a' }]));
    check('0.19 random-sort watch: ...and that order kept from then on', !buggy.fetches.length && buggy.last() === order.replace('a', 'a*') && appliedCount(buggy.w, 'random-sort') === 1, `${buggy.fetches} ${buggy.shows}`);
    check('0.19 random-sort watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && !fixed.fetches.length && modeOf(fixed.w, 'random-sort') === 'watch');
});
test('random-sort', async check => {
    // A Random answer saved before the page loaded (restored by the persister) is Jellyfin's: fetched again at the
    // next track change, as without the fix; the new one is kept. With home-rows on too (both wrap invalidateQueries).
    const p = await libraryPage(['home-rows', 'random-sort'], { saved: { 'movies - X': byRandom } });
    p.restore('X', 'movies', byRandom, ['f', 'e', 'd', 'c', 'b', 'a'], 10000);
    await p.go('X', 'movies');
    check('0.19 random-sort: a restored Random answer younger than a minute: shown, not fetched (as Jellyfin does)', p.last() === 'fedcba' && !p.fetches.includes('X Random'), `${p.fetches} ${p.shows}`);
    await p.step(() => p.userData(playedC));
    const order = p.last();
    check('0.19 random-sort: ...a track change fetches it again, not counted', p.fetches.join() === 'X Random' && order !== 'fedc*ba' && appliedCount(p.w, 'random-sort') === 0, `${p.fetches} ${p.shows}`);
    p.tick(2000);
    await p.step(() => p.userData([{ ItemId: 'a', Played: true, Key: 'a' }]));
    check('0.19 random-sort: ...and the answer fetched on this page kept, with home-rows wrapping invalidateQueries too', !p.fetches.length && p.last() === order.replace('a', 'a*') && appliedCount(p.w, 'random-sort') === 1, `${p.fetches} ${p.shows}`);
    const options = key => p.client.defaultQueryOptions({ queryKey: key }).staleTime;
    check('0.19 random-sort: other queries keep Jellyfin\'s staleTime (useGetItems\' Random, a library by name)', options(['Items', { SortBy: 'Random' }]) === 60000 && options(viewKey('X', 'movies', viewDefaults())) === 60000 &&
        typeof options(viewKey('X', 'movies', byRandom)) === 'function');
});
test('random-sort', async check => {
    // Until a Random view has been seen, a UserDataChanged message and Jellyfin's invalidateQueries leave the query
    // cache to Jellyfin: its own invalidateQueries is the only one to look through it (twice: marking queries stale,
    // then fetching the watched ones again).
    const p = await libraryPage(['random-sort']);
    await p.go('X', 'movies');
    const cache = p.client.getQueryCache(), findAll = cache.findAll;
    let looks = 0;
    cache.findAll = filters => { looks++; return findAll.call(cache, filters); };
    await p.step(() => p.userData(playedC));
    check('0.19 random-sort: before a Random view, the cache is looked through by Jellyfin only', looks === 2 && p.fetches.join() === 'X SortName', `${looks} ${p.fetches}`);
    const jellyfins = looks;
    await p.sort({ SortBy: ['Random'] });
    looks = 0;
    p.tick(2000);
    await p.step(() => p.userData(playedC));
    check('0.19 random-sort: ...then by the fix too, and the Random order kept', looks > jellyfins && !p.fetches.length && appliedCount(p.w, 'random-sort') === 1, `${looks} ${p.fetches}`);
    const both = await libraryPage('f=random-sort&c=home-rows');
    check('0.19 random-sort: with home-rows (checking) hearing UserDataChanged too, one subscription for both', both.handlers.length === 2, String(both.handlers.length));
});
test('random-sort', async check => {
    // Checking: Jellyfin's handlers for a message running ahead of the fix's, the clock moving on between them: its
    // mark of the view still counts as after the message, so no clean pass (code review).
    const p = await libraryPage('f=&c=random-sort');
    await toRandom(p);
    const [fix, jellyfin] = p.handlers;
    p.handlers.splice(0, 2, jellyfin, () => p.tick(1), fix);
    await p.step(() => p.userData(playedC));
    await wait(1600);
    check('0.19 random-sort check: Jellyfin\'s handler ahead of the fix\'s, a millisecond between: the bug, no clean pass', checksOf(p) === 'random-sort:bug', checksOf(p));
});
test('random-sort', async check => {
    // A message naming part of an item's user data: the rest of the item's kept (code review). Then a switch to
    // another server (a new window.ApiClient, ServerConnections.setLocalApiClient): the Random view shown again moves
    // the subscription to its socket, whose messages still reach the kept answer.
    const p = await libraryPage(['random-sort']);
    await toRandom(p);
    p.tick(2000);
    await p.step(() => p.userData([{ ItemId: 'c', Played: true }]));
    const c = () => p.randomQueries('X')[0].state.data.Items.find(i => i.Id === 'c').UserData;
    check('0.19 random-sort: a message naming Played only: merged into the item\'s user data, IsFavorite kept', c().Played === true && c().IsFavorite === false && !p.fetches.length, JSON.stringify(c()));
    const other = [];
    p.w.ApiClient = Object.assign({}, p.w.ApiClient, { subscribe: (types, fn) => { if (types.includes('UserDataChanged')) { other.push(fn); } return () => {}; } });
    await p.go();
    await p.go('X', 'movies');
    const msg = { MessageType: 'UserDataChanged', Data: { UserId: 'u1', UserDataList: [{ ItemId: 'a', Played: true, PlaybackPositionTicks: 0, IsFavorite: true, Key: 'a' }] } };
    p.tick(2000);
    await p.step(() => { other.forEach(h => h(msg)); p.client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] }); });
    const a = p.randomQueries('X')[0].state.data.Items.find(i => i.Id === 'a').UserData;
    check('0.19 random-sort: another server\'s ApiClient: subscribed to as the Random view shows again, its messages kept in the answer', other.length === 1 && a.Played === true && a.IsFavorite === true && !p.fetches.length, `${other.length} ${JSON.stringify(a)} ${p.fetches}`);
});
test('random-sort', async check => {
    // A query cache whose methods the script doesn't know: the fix stands aside, the page works as Jellyfin's.
    const p = await libraryPage(['random-sort'], { renamed: true });
    await toRandom(p);
    const first = p.last();
    await p.step(() => p.userData(playedC));
    check('0.19 random-sort: a query cache of another shape: a library sorted by Random fetched again as Jellyfin does', p.w.__webClientFixes.found.queryClient === true && p.fetches.join() === 'X Random' && p.last() !== first.replace('c', 'c*') && appliedCount(p.w, 'random-sort') === 0, `${p.fetches} ${p.shows}`);
});
