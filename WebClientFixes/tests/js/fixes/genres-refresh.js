// ================================================================ genres-refresh (#8993)
'use strict';
const { appliedCount, checksOf, libraryPage, modeOf, mountQuery, playedC, test, wait } = require('../shared');

// The modern app (libraryPage, off the library pages) showing a library's Genres tab: the genres themselves, and three
// rows, each with a useGetItems of its own (useFetchItems.ts v12.4 54-72: random, kept) and the ItemsContainer round
// it, which calls invalidateQueries({ queryKey: undefined }) at each UserDataChanged message, after the page's other
// handlers (opts.keyed: a Jellyfin that gives each row its key; opts.quiet: one whose rows don't call). A fetch takes
// a moment: asked counts those begun, stopped those cancelled. row(n): its items, played ones marked *.
async function genresTab(fixes, opts = {}) {
    const p = await libraryPage(fixes), { client } = p, seen = { asked: 0, stopped: 0 };
    const fetching = answer => ({ signal }) => {
        seen.asked++;
        signal.addEventListener('abort', () => { seen.stopped++; });
        return new Promise(r => setTimeout(() => r(answer()), 1));
    };
    const items = made => () => { const n = made.n++ % 4, ids = ['a', 'b', 'c', 'd']; return { Items: ids.slice(n).concat(ids.slice(0, n)).map(Id => ({ Id, UserData: { ItemId: Id, Played: false } })) }; };
    const keys = ['g1', 'g2', 'g3'].map(g => ['Items', { sortBy: ['Random'], genreIds: [g], limit: 25 }]);
    const leave = [mountQuery(client, { queryKey: ['Genres', 'X'], queryFn: fetching(() => ({ pages: [] })) })];
    const made = keys.map((key, i) => ({ n: i })); // each row's order moves on at each fetch
    const rows = () => keys.map((queryKey, i) => {
        const call = () => { if (!opts.quiet) { client.invalidateQueries({ queryKey: opts.keyed ? queryKey : undefined }); } };
        p.handlers.push(call);
        const off = mountQuery(client, { queryKey, queryFn: fetching(items(made[i])), gcTime: Infinity, refetchOnMount: false });
        return () => { p.handlers.splice(p.handlers.indexOf(call), 1); off(); };
    });
    leave.push(...rows());
    await wait(20);
    const shown = q => client.getQueryData(q).Items.map(i => i.Id + (i.UserData.Played ? '*' : '')).join('');
    return Object.assign(p, {
        seen, keys, rows, row: n => shown(keys[n]), all: () => keys.map(shown).join(),
        leave: () => leave.forEach(off => off()),
        change: async (list = playedC) => { seen.asked = seen.stopped = 0; p.userData(list); await wait(20); }
    });
}
const said = p => p.all() + '; asked ' + p.seen.asked + ', stopped ' + p.seen.stopped + '; applied ' + appliedCount(p.w, 'genres-refresh') + '; checks ' + checksOf(p) + '; failed ' + p.w.__webClientFixes.failed.join();
const marked = order => order.replace(/c/g, 'c*');

test('genres-refresh', async check => {
    const off = await genresTab([]), was = off.all();
    await off.change();
    check('genres-refresh: off: one message: every query fetched again for each row, all but the last stopped, the rows in a new order (the bug)', off.seen.asked === 12 && off.seen.stopped === 8 && off.all().replace(/\*/g, '') !== was, said(off));
    const on = await genresTab(['genres-refresh']), order = on.all();
    await on.change();
    check('genres-refresh: one message: nothing fetched, the rows in their order, the item marked played in each', !on.seen.asked && on.all() === marked(order) && appliedCount(on.w, 'genres-refresh') === 1, said(on));
    await on.change([{ ItemId: 'c', Played: false }]);
    check('genres-refresh: ...and the mark taken off at the next, counted once a message', !on.seen.asked && on.all() === order && appliedCount(on.w, 'genres-refresh') === 2 && !on.w.__webClientFixes.failed.length, said(on));
    on.leave();
    await on.change();
    on.rows();
    await wait(20);
    check('genres-refresh: a message while on another page: marked in the rows on coming back', on.all() === marked(order), said(on));
});

test('genres-refresh', async check => {
    // Calls that aren't a Genres row's run as they are.
    const p = await genresTab(['genres-refresh']), order = p.all();
    p.seen.asked = 0;
    await p.client.invalidateQueries({ queryKey: undefined, type: 'all', refetchType: 'active' });
    check('genres-refresh: a card\'s Played or Favourite button: Jellyfin\'s, every query fetched once', p.seen.asked === 4 && p.all() !== order, said(p));
    p.seen.asked = 0;
    await p.client.invalidateQueries();
    await p.client.invalidateQueries({ queryKey: ['Genres'] });
    check('genres-refresh: ...as calls with no filters, or a key', p.seen.asked === 5, said(p));
    p.leave();
    const stale = () => p.client.getQueryCache().findAll().filter(q => q.state.isInvalidated).length, before = stale();
    await p.client.invalidateQueries({ queryKey: undefined });
    check('genres-refresh: with no Genres rows shown, a call without a key too', stale() === before + 4 && !appliedCount(p.w, 'genres-refresh'), before + ' ' + stale() + ' ' + said(p));
    const both = await genresTab(['genres-refresh', 'random-sort', 'home-rows']), kept = both.all();
    await both.change();
    check('genres-refresh: with the other fixes that hear these calls on too', !both.seen.asked && both.all() === marked(kept) && !both.w.__webClientFixes.failed.length, said(both));
});

test('genres-refresh', async check => {
    const [buggy, keyed, quiet] = await Promise.all([genresTab('f=&c=genres-refresh'), genresTab('f=&c=genres-refresh', { keyed: true }), genresTab('f=&c=genres-refresh', { quiet: true })]);
    const order = buggy.all();
    await Promise.all([buggy, keyed, quiet].map(p => p.change()));
    check('genres-refresh check: such calls are the bug, and kept back', checksOf(buggy) === 'genres-refresh:bug' && !buggy.seen.asked && buggy.all() === marked(order), said(buggy));
    check('genres-refresh check: rows with their keys: fetched once each, nothing told yet', keyed.seen.asked === 3 && !checksOf(keyed), said(keyed));
    await wait(1600);
    check('genres-refresh check: ...then a clean pass, as for rows that leave everything alone', checksOf(keyed) === 'genres-refresh:clean' && checksOf(quiet) === 'genres-refresh:clean' && checksOf(buggy) === 'genres-refresh:bug', said(keyed) + ' / ' + said(quiet) + ' / ' + said(buggy));
    const away = await genresTab('f=&c=genres-refresh', { quiet: true });
    away.leave();
    await away.change();
    await wait(1600);
    check('genres-refresh check: no Genres rows shown: nothing told', !checksOf(away), said(away));
    const w = await genresTab('f=&w=genres-refresh');
    await w.change();
    check('genres-refresh watch: the bug reported, and the fix back on at once', checksOf(w) === 'genres-refresh:bug' && modeOf(w.w, 'genres-refresh') === 'fix' && !w.seen.asked, said(w));
});
