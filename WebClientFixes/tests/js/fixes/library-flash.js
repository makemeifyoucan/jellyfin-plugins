// ================================================================ library-flash (#8489)
'use strict';
const {
    appliedCount, appliedDetails, backToSorted, byDate, checks, checksOf, LIBRARY_ITEMS, libraryPage, modeOf, test,
    viewDefaults
} = require('../shared');

// On the library page (libraryPage, in the shared helpers).
test('library-flash', async check => {
    const p = await libraryPage(['library-flash']);
    check('0.19 library-flash: the query cache found from the React root; LibraryProvider\'s observer found, its getOptimisticResult hooked, the cache\'s build Jellyfin\'s',
        p.w.__webClientFixes.found.queryClient === true && p.observer().getOptimisticResult !== p.jellyfins.getOptimisticResult && p.client.getQueryCache().build === p.jellyfins.build);
    await p.go('X', 'movies');
    check('0.19 library-flash: a library entered with nothing saved: the spinner, then its items by name, nothing dropped', p.shows.join() === 'spinner,spinner,abcdef' && p.fetches.join() === 'X SortName' && appliedCount(p.w, 'library-flash') === 0, p.shows.join());
    await p.sort({ SortBy: ['DateCreated'] });
    check('0.19 library-flash: sorted by date added: fetched', p.shows.join() === 'spinner,fedcba' && p.fetches.join() === 'X DateCreated', p.shows.join());
    await p.go();
    await p.go('X', 'movies');
    check('0.19 library-flash: back from the home screen: the spinner, not its items by name, then by date added', p.shows.join() === 'spinner,fedcba', p.shows.join());
    check('0.19 library-flash: ...the answer by name dropped (counted once), its new fetch cancelled as the page moved on; the one by date added shown from the cache', appliedCount(p.w, 'library-flash') === 1 &&
        /^movies: dropped the items cached with the settings of the page before/.test(appliedDetails(p.w, 'library-flash')[0]) && p.fetches.join() === 'X SortName' && p.cancelled().join() === 'X SortName', `${p.fetches} ${p.cancelled()}`);
    await p.sort({ StartIndex: 100 });
    await p.sort({ StartIndex: 0 });
    check('0.19 library-flash: another page and back: the first page shown from the cache, nothing dropped', p.shows.join() === 'fedcba' && !p.fetches.length && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
    await p.go('Y', 'movies');
    check('0.19 library-flash: a library with nothing saved: Jellyfin\'s defaults, left to Jellyfin', p.shows.join() === 'spinner,spinner,abcdef' && appliedCount(p.w, 'library-flash') === 1 && p.cancelled().join() === 'X SortName,Y DateCreated', `${p.shows} ${p.cancelled()}`);
    await p.go('X', 'movies');
    check('0.19 library-flash: from it to the library sorted by date added (by name cached no more): its spinner, then by date added', p.shows.join() === 'spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
    check('0.19 library-flash: on: nothing reported', !checks(p.posts).length);
});
test('library-flash', async check => {
    const p = await libraryPage([]);
    await backToSorted(p);
    check('0.19 library-flash: off: back to the library: its items by name first, then by date added (the bug the fix is for)', p.shows.join() === 'abcdef,fedcba' && !p.fetches.length, p.shows.join());
});
test('library-flash', async check => {
    // Checking: 12.4, and a Jellyfin that reads a view's saved settings in its first render.
    const [buggy, fixed] = await Promise.all([libraryPage('f=&c=library-flash'), libraryPage('f=&c=library-flash', { readsAtOnce: true })]);
    await Promise.all([backToSorted(buggy), backToSorted(fixed)]);
    check('0.19 library-flash check: 12.4: the bug, reported once, repaired as when on (the spinner first)', checksOf(buggy) === 'library-flash:bug' && buggy.shows.join() === 'spinner,fedcba' && appliedCount(buggy.w, 'library-flash') === 1, `${checks(buggy.posts)} ${buggy.shows}`);
    check('0.19 library-flash check: a Jellyfin that reads the saved settings at once: a clean pass, nothing dropped', checksOf(fixed) === 'library-flash:clean' && fixed.shows.join() === 'fedcba' && appliedCount(fixed.w, 'library-flash') === 0, `${checks(fixed.posts)} ${fixed.shows}`);
});
test('library-flash', async check => {
    const [buggy, fixed] = await Promise.all([libraryPage('f=&w=library-flash'), libraryPage('f=&w=library-flash', { readsAtOnce: true })]);
    await Promise.all([backToSorted(buggy), backToSorted(fixed)]);
    check('0.19 library-flash watch: 12.4: the flash left as Jellyfin shows it, the bug reported, the fix back on', buggy.shows.join() === 'abcdef,fedcba' && checksOf(buggy) === 'library-flash:bug' && modeOf(buggy.w, 'library-flash') === 'fix' && appliedCount(buggy.w, 'library-flash') === 0, `${buggy.shows} ${checks(buggy.posts)}`);
    await buggy.go();
    await buggy.go('X', 'movies');
    check('0.19 library-flash watch: ...and the next time repaired', buggy.shows.join() === 'spinner,fedcba' && appliedCount(buggy.w, 'library-flash') === 1, buggy.shows.join());
    check('0.19 library-flash watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && modeOf(fixed.w, 'library-flash') === 'watch' && fixed.shows.join() === 'fedcba');
});
test('library-flash', async check => {
    // A reload on the library (a new observer reads the saved settings at once), then an answer the persister
    // restores, then the library entered again from the home screen.
    const p = await libraryPage('f=&c=library-flash', { saved: { 'movies - X': byDate }, start: ['X', 'movies'] });
    check('0.19 library-flash check: a reload on the library: its saved settings at once, nothing told or dropped', p.last() === 'fedcba' && !checks(p.posts).length && appliedCount(p.w, 'library-flash') === 0, `${p.shows} ${checks(p.posts)}`);
    await p.go();
    p.restore('X', 'movies', viewDefaults(), LIBRARY_ITEMS, 30000);
    check('0.19 library-flash: an answer by name restored as the page loads (hydrate) is not dropped as it is restored', p.cached('X', 'movies', viewDefaults()) && p.cached('X', 'movies', viewDefaults()).state.data && appliedCount(p.w, 'library-flash') === 0);
    await p.go('X', 'movies');
    check('0.19 library-flash: ...but as the library is entered with the home screen\'s settings', p.shows.join() === 'spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1 && checksOf(p) === 'library-flash:bug', `${p.shows} ${checks(p.posts)}`);
});
test('library-flash', async check => {
    // LibraryProvider's observer subscribed before the script found the query cache: found among the cache's queries
    // as the cache is found, so the page's first library visit, an answer by name restored, is repaired too.
    const p = await libraryPage(['library-flash'], { saved: { 'movies - X': byDate }, late: true });
    p.restore('X', 'movies', viewDefaults(), LIBRARY_ITEMS, 30000);
    await p.go('X', 'movies');
    check('0.19 library-flash: the observer subscribed before the cache was found: the first library visit repaired', p.shows.join() === 'spinner,spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
});
test('library-flash', async check => {
    // Live TV from the menu (collectionType=livetv): its views' settings are kept under '<view type> - livetv'
    // (useCurrentTab's settings key), not under the library id (none there).
    const p = await libraryPage(['library-flash'], { hash: '#/livetv?collectionType=livetv', saved: { 'channels - livetv': byDate } });
    p.restore(null, 'channels', viewDefaults(), LIBRARY_ITEMS, 30000);
    await p.go(null, 'channels');
    check('0.19 library-flash: Live TV\'s Channels, its settings saved under \'channels - livetv\': repaired', p.shows.join() === 'spinner,spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
});
test('library-flash', async check => {
    // A query cache whose methods the script doesn't know: the fix stands aside, the page works as Jellyfin's.
    const p = await libraryPage(['library-flash'], { renamed: true });
    await backToSorted(p);
    check('0.19 library-flash: a query cache of another shape: nothing done, the page as Jellyfin shows it', p.w.__webClientFixes.found.queryClient === true && p.shows.join() === 'abcdef,fedcba' && appliedCount(p.w, 'library-flash') === 0, p.shows.join());
});
