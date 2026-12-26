// ================================================================ genres-refresh (#8993)
'use strict';
const { appliedCount, checksOf, libraryPage, modeOf, mountQuery, playedC, test, wait } = require('../shared');

// The modern app (libraryPage, off the library pages) showing a library's Genres tab: the genres themselves, and rows
// (opts.rows, 3), each with a useGetItems of its own (useFetchItems.ts v12.4 54-72: random, kept) and, once it has an
// answer, the ItemsContainer round it, which calls invalidateQueries({ queryKey: undefined }) at each UserDataChanged
// message, after the page's other handlers, or before them (opts.ahead). opts.keyed: a Jellyfin that gives each row its
// key; opts.shared: one that gives every row this key; opts.quiet: one whose rows don't call. asked: the fetches begun since the last change, stopped: those cancelled.
async function genresTab(fixes, opts = {}) {
    const p = await libraryPage(fixes), { client } = p, seen = { asked: 0, stopped: 0 };
    const fetching = answer => ({ signal }) => {
        seen.asked++;
        signal.addEventListener('abort', () => { seen.stopped++; });
        return new Promise(r => setTimeout(() => r(answer), 1));
    };
    const keys = ['g1', 'g2', 'g3'].slice(0, opts.rows || 3).map(g => ['Items', { sortBy: ['Random'], genreIds: [g], limit: 25 }]);
    const leave = [mountQuery(client, { queryKey: ['Genres', 'X'], queryFn: fetching({ pages: [] }) })];
    keys.forEach(queryKey => {
        const call = () => {
            if (!opts.quiet && client.getQueryData(queryKey)) { client.invalidateQueries({ queryKey: opts.keyed ? queryKey : opts.shared }); }
        };
        p.handlers[opts.ahead ? 'unshift' : 'push'](call);
        leave.push(mountQuery(client, { queryKey, queryFn: fetching({ Items: [] }), gcTime: Infinity, refetchOnMount: false }));
    });
    if (!opts.loading) { await wait(20); }
    return Object.assign(p, {
        seen, leave: () => leave.forEach(off => off()),
        change: async () => { seen.asked = seen.stopped = 0; p.tick(2000); p.userData(playedC); await wait(20); }
    });
}
const said = p => 'asked ' + p.seen.asked + ', stopped ' + p.seen.stopped + '; applied ' + appliedCount(p.w, 'genres-refresh') + '; checks ' + checksOf(p) + '; failed ' + p.w.__webClientFixes.failed.join();

test('genres-refresh', async check => {
    const off = await genresTab([]);
    await off.change();
    check('genres-refresh: off: one message: every query fetched again for each row, all but the last stopped (the bug)', off.seen.asked === 12 && off.seen.stopped === 8, said(off));
    const on = await genresTab(['genres-refresh']);
    await on.change();
    check('genres-refresh: one message: every query fetched once', on.seen.asked === 4 && !on.seen.stopped && appliedCount(on.w, 'genres-refresh') === 1, said(on));
    await on.change();
    check('genres-refresh: ...and at the next message, counted once each', on.seen.asked === 4 && !on.seen.stopped && appliedCount(on.w, 'genres-refresh') === 2 && !on.w.__webClientFixes.failed.length, said(on));
    const one = await genresTab(['genres-refresh'], { rows: 1 });
    await one.change();
    check('genres-refresh: a single row: Jellyfin\'s one call', one.seen.asked === 2 && !appliedCount(one.w, 'genres-refresh'), said(one));
    const all = await genresTab(['genres-refresh', 'random-sort', 'home-rows'], { ahead: true });
    await all.change();
    check('genres-refresh: with the other fixes that hear these calls on, the rows heard first', all.seen.asked === 4 && appliedCount(all.w, 'genres-refresh') === 1 && !all.w.__webClientFixes.failed.length, said(all));
});

test('genres-refresh', async check => {
    // Other calls run as they are, twice in a task too.
    const p = await genresTab(['genres-refresh']);
    const twice = async filters => { p.seen.asked = 0; await Promise.all([p.client.invalidateQueries(filters), p.client.invalidateQueries(filters)]); return p.seen.asked; };
    const button = await twice({ queryKey: undefined, type: 'all', refetchType: 'active' }), none = await twice(), key = await twice({ queryKey: ['Genres'] });
    check('genres-refresh: a card\'s Played or Favourite button, a call with no filters, one with a key: Jellyfin\'s', button === 8 && none === 8 && key === 2 && !appliedCount(p.w, 'genres-refresh'), [button, none, key].join() + ' ' + said(p));
});

test('genres-refresh', async check => {
    const on = 'f=&c=genres-refresh';
    const [buggy, ahead, keyed, quiet, one, away] = await Promise.all([{}, { ahead: true }, { keyed: true }, { quiet: true }, { rows: 1 }, { quiet: true }].map(o => genresTab(on, o)));
    away.leave();
    const loading = await genresTab(on, { loading: true }); // the message comes before the rows' answers
    await Promise.all([loading, buggy, ahead, keyed, quiet, one, away].map(p => p.change()));
    check('genres-refresh check: such calls are the bug, and all but the first dropped', checksOf(buggy) === 'genres-refresh:bug' && buggy.seen.asked === 4 && checksOf(ahead) === 'genres-refresh:bug', said(buggy) + ' / ' + said(ahead));
    check('genres-refresh check: rows with their keys: fetched once each, nothing told yet', keyed.seen.asked === 3 && !checksOf(keyed), said(keyed));
    await wait(1600);
    check('genres-refresh check: ...then a clean pass, as for rows that leave everything alone', checksOf(keyed) === 'genres-refresh:clean' && checksOf(quiet) === 'genres-refresh:clean', said(keyed) + ' / ' + said(quiet));
    check('genres-refresh check: ...none where the bug was seen, whichever heard the message first', checksOf(buggy) === 'genres-refresh:bug' && checksOf(ahead) === 'genres-refresh:bug', said(buggy) + ' / ' + said(ahead));
    check('genres-refresh check: one row, rows still loading, no rows shown: nothing told', !checksOf(one) && !checksOf(loading) && !checksOf(away), [one, loading, away].map(said).join(' / '));
    // Another server's ApiClient (ServerConnections.setLocalApiClient): its messages, from its rows showing on.
    const s = await genresTab(on, { quiet: true }), other = [];
    s.w.ApiClient = Object.assign({}, s.w.ApiClient, { subscribe: (types, fn) => { if (types.includes('UserDataChanged')) { other.push(fn); } return () => {}; } });
    mountQuery(s.client, { queryKey: ['Items', { sortBy: ['Random'], genreIds: ['g4'], limit: 25 }], queryFn: async () => ({ Items: [] }) });
    await wait(20);
    check('genres-refresh check: another server: its messages heard as its rows show', other.length === 1, other.length + ' ' + said(s));
    const half = await genresTab(on, { shared: ['Items'] });
    await half.change();
    await wait(1600);
    check('genres-refresh check: a key the rows share: the bug as well, no clean pass', checksOf(half) === 'genres-refresh:bug' && half.seen.asked === 3, said(half));
    const w = await genresTab('f=&w=genres-refresh');
    await w.change();
    check('genres-refresh watch: the bug reported, and the fix back on at once', checksOf(w) === 'genres-refresh:bug' && modeOf(w.w, 'genres-refresh') === 'fix' && w.seen.asked === 4, said(w));
});
