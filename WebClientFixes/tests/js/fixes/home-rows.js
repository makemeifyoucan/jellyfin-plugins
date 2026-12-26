// ================================================================ home-rows (#8498, #8543)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, coreOf, jellyfinQueries, logDetail, modeOf, refuseInvalidate,
    renderReact, restoreQueries, setup, test, wait
} = require('../shared');

// jellyfin-web's query cache (jellyfinQueries), where master's query doesn't go through fetchQuery, and the
// persister's restore gives a query already cached the saved state only if it is newer (setState).
// The home screen's rows through that cache: Continue Watching fetched, the episode finished (the server's answer
// changes), Jellyfin's UserDataChanged handler marks only ['User', id, 'Items'] stale, then the home screen
// refreshes within the minute. The page loads (this script starts) at 1000 s. opts.via: how the row is loaded,
// 'fetchQuery' (12.4), 'query' (master) or 'useQuery' (a useQuery mounting, as useResumeItems would). opts.saved:
// Continue Watching's items as saved before the page loaded (opts.savedAgo before it, 20 s by default; savedState:
// more of the saved state), which the persister restores after React's first render (an effect, then IndexedDB),
// or before it with restoreFirst (hydrate(saved): the persister restoring those; then restored(client), if given). opts.observedFirst: a useQuery built
// while the cache was being restored; opts.loadFirst: the row's load begun before the restore, its answer held until
// release(). opts.resume: what the server has in Continue Watching (e1 being watched, by default). opts.queries: more
// of the client's default query options; opts.queryOnly: a client without fetchQuery (only query, which master's
// TanStack keeps).
// userData(list): a UserDataChanged message for u1 as the server sends it, to the handlers subscribed through
// apiClient.subscribe (this script's, once it found the query cache) and jellyfin-web's QueryClientEventHandler,
// which marks ['User', id, 'Items'] stale (and `also` more, in a Jellyfin that fixed the bug); that one subscribes as
// React mounts it, after this script's, unless jellyfinFirst.
const RESUME = ['User', 'u1', 'ResumeItems', { limit: 12 }];
const watchingE1 = () => [{ Id: 'e1', UserData: { PlaybackPositionTicks: 600000000, Played: false } }];
const rowIds = data => data.Items.map(i => i.Id).join(',');
async function homeRows(fixes, opts = {}) {
    const server = { resume: opts.resume || watchingE1() };
    let clock = 1000000;
    const handlers = [];
    const s = await setup(fixes, {
        react: true,
        before: win => {
            win.Date.now = () => clock;
            win.ApiClient.subscribe = (types, fn) => { if (types.includes('UserDataChanged')) { handlers.push(fn); } return () => {}; };
        }
    });
    const client = jellyfinQueries(s.w, { master: opts.via === 'query' || opts.queryOnly, queries: opts.queries }), core = coreOf.get(client);
    const original = { fetchQuery: client.fetchQuery, query: client.query, invalidateQueries: client.invalidateQueries };
    if (opts.queryOnly) { client.fetchQuery = undefined; }
    const via = opts.via || (client.fetchQuery ? 'fetchQuery' : 'query');
    const resumeOptions = (extra = {}) => Object.assign({ queryKey: RESUME, queryFn: () => Promise.resolve({ Items: server.resume.slice() }) }, extra);
    const saved = opts.saved && [{ queryKey: RESUME, state: Object.assign({ data: { Items: opts.saved }, dataUpdatedAt: clock - (opts.savedAgo || 20000), status: 'success', isInvalidated: false }, opts.savedState) }];
    const hydrate = list => restoreQueries(client, list);
    let observer = opts.observedFirst ? new core.QueryObserver(client, resumeOptions()) : null, release = null;
    const first = opts.loadFirst ? client[via](resumeOptions({ queryFn: () => new Promise(r => { release = () => r({ Items: server.resume.slice() }); }) })) : null;
    if (saved && opts.restoreFirst) { hydrate(saved); }
    if (opts.restored) { opts.restored(client); }
    if (opts.renderLater) { await wait(50); }
    renderReact(s.w, client);
    await wait(20);
    if (saved && !opts.restoreFirst) { hydrate(saved); }
    // What the row shows once loaded (a useQuery: mounting, the one built early first, and its fetch if any).
    const row = async extra => {
        if (via === 'useQuery') {
            const ob = observer || new core.QueryObserver(client, resumeOptions(extra));
            observer = null;
            ob.subscribe(() => {});
            const q = ob.getCurrentQuery();
            return rowIds(q.state.fetchStatus === 'fetching' ? await q.promise : q.state.data);
        }
        return rowIds(await client[via](resumeOptions(extra)));
    };
    const userData = (list, o = {}) => {
        const msg = { MessageType: 'UserDataChanged', Data: { UserId: 'u1', UserDataList: list } };
        const jellyfin = () => { client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] }); if (o.also) { client.invalidateQueries({ queryKey: o.also }); } };
        (o.jellyfinFirst ? [jellyfin].concat(handlers) : handlers.concat([jellyfin])).forEach(h => h(msg));
    };
    const resumeQuery = () => client.getQueryCache().find({ queryKey: RESUME });
    return Object.assign(s, {
        client, original, server, row, userData, handlers, first, resumeQuery, hydrate, release: () => release(),
        tick: ms => { clock += ms; }, statusChanged: () => client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] })
    });
}
const finished = [{ ItemId: 'e1', Played: true, PlaybackPositionTicks: 0 }];
const favourite = [{ ItemId: 'e1', Played: false, PlaybackPositionTicks: 600000000, IsFavorite: true }];
const JUDGED = 1600; // the judgement comes 1.5 s after the message
test('home-rows', async check => {
    // Checking, then a switch to another server (a new window.ApiClient, ServerConnections.setLocalApiClient), with
    // no Random view to move the subscription: its home rows loading move it to the new client's socket.
    const h = await homeRows('f=&c=home-rows');
    await h.row();
    const first = h.handlers.length;
    const other = [];
    h.w.ApiClient = Object.assign({}, h.w.ApiClient, { subscribe: (types, fn) => { if (types.includes('UserDataChanged')) { other.push(fn); } return () => {}; } });
    h.tick(70000); // the row stale by then: the new server's home fetches it
    await h.row();
    check('home-rows: checking, another server\'s ApiClient: its messages subscribed to as its home rows load', first === 1 && other.length === 1 && h.client.fetched.length === 2, first + ' ' + other.length + ' ' + h.client.fetched.join());
});
test('home-rows', async check => {
    // The fix's own invalidate failing as it marks the row stale: the row's answer as Jellyfin has it, not left
    // marked (so judged again), the failure listed.
    const h = await homeRows(['home-rows']);
    await h.row();
    refuseInvalidate(h.client);
    h.server.resume = [];
    await h.statusChanged();
    const q = h.resumeQuery(), failed = h.w.__webClientFixes.failed;
    check('home-rows: the fix\'s invalidate failing: the row as Jellyfin has it, not left marked, the failure listed', !q.state.isInvalidated && !q.__wcfMark && failed.includes('could not hook the home rows: no invalidate'), q.state.isInvalidated + ' ' + JSON.stringify(q.__wcfMark) + ' ' + failed.join(' | '));
});
test('home-rows', async check => {
    const h = await homeRows(['home-rows']);
    check('0.15 home-rows: the query cache is found from the React root once React renders, and its events listened to', h.w.__webClientFixes.found.queryClient === true && h.client.getQueryCache().listeners.size === 1);
    check('0.15 home-rows: ...fetchQuery and query left as Jellyfin has them, only invalidateQueries wrapped', h.client.fetchQuery === h.original.fetchQuery && h.client.query === h.original.query && h.client.invalidateQueries !== h.original.invalidateQueries);
    check('0.15 home-rows: first load fetched', await h.row() === 'e1' && h.client.fetched.length === 1);
    h.server.resume = []; // the episode was finished
    await h.statusChanged();
    h.tick(10000); // the refresh 10 s later, inside the minute
    check('0.15 home-rows: refreshed within the minute: fetched fresh, the finished episode gone', await h.row() === '' && h.client.fetched.length === 2, h.client.fetched.join());
    await wait(20);
    check('0.15 home-rows: counted as stepping in (the cached row was out of date)', appliedCount(h.w, 'home-rows') === 1 && /Continue Watching/.test(logDetail(h.w, 0)));
    h.tick(5000);
    await h.row();
    check('0.15 home-rows: back to the home screen with no change since: Jellyfin\'s cache (no request)', h.client.fetched.length === 2, h.client.fetched.join());
    await h.statusChanged(); // a change that leaves the row as it was
    h.tick(5000);
    await h.row();
    await wait(20);
    check('0.15 home-rows: a fresh fetch that changes nothing isn\'t counted', h.client.fetched.length === 3 && appliedCount(h.w, 'home-rows') === 1);
    await h.client.invalidateQueries({ queryKey: ['User', 'u2', 'Items'] });
    h.tick(5000);
    await h.row();
    check('0.15 home-rows: another user\'s change leaves this user\'s rows cached', h.client.fetched.length === 3, h.client.fetched.join());
    const other = { queryKey: ['User', 'u1', 'Items', 'x'], queryFn: () => Promise.resolve({ Items: [] }) };
    await h.client.fetchQuery(other);
    await h.client.fetchQuery(other);
    check('0.15 home-rows: other queries keep Jellyfin\'s cache', h.client.fetched.filter(k => k[2] === 'Items').length === 1);
    h.server.resume = watchingE1();
    await h.statusChanged();
    h.tick(70000); // past the minute: Jellyfin would have fetched it anyway
    await h.row();
    await wait(20);
    check('0.15 home-rows: a row this fix marked stale, fetched once past its minute: not counted', h.client.fetched.length === 5 && appliedCount(h.w, 'home-rows') === 1, h.client.fetched.join());
});
test('home-rows', async check => {
    // Saved 20 s before a reload (the episode since finished on another device): marked stale as the persister
    // restores it, so the first load fetches it anew; then cached.
    const h = await homeRows(['home-rows'], { saved: watchingE1() });
    check('0.15 home-rows: an answer saved before the page loaded is marked stale as it is restored (nothing fetched then)', h.resumeQuery().state.isInvalidated === true && h.client.fetched.length === 0);
    h.server.resume = [];
    h.tick(5000);
    check('0.15 home-rows: the first load after a reload doesn\'t trust the saved answer', await h.row() === '' && h.client.fetched.length === 1);
    await wait(20);
    check('0.15 home-rows: ...counted, the saved row was out of date', appliedCount(h.w, 'home-rows') === 1 && /^Continue Watching: /.test(appliedDetails(h.w, 'home-rows')[0]));
    h.tick(5000);
    await h.row();
    check('0.15 home-rows: ...and from then on Jellyfin\'s cache', h.client.fetched.length === 1);
});
test('home-rows', async check => {
    const h = await homeRows([], { saved: watchingE1() });
    h.server.resume = [];
    h.tick(5000);
    check('0.15 home-rows: off: the saved answer is shown after a reload (the bug the fix is for)', await h.row() === 'e1' && h.client.fetched.length === 0);
    check('0.15 home-rows: off: the query cache isn\'t listened to, nothing wrapped', h.client.getQueryCache().listeners.size === 0 && h.client.invalidateQueries === h.original.invalidateQueries);
});
test('home-rows', async check => {
    // The persister restored the cache before React rendered into #reactRoot (where the cache is found from).
    const h = await homeRows(['home-rows'], { saved: watchingE1(), restoreFirst: true, renderLater: true });
    check('0.15 home-rows: React rendering after the script starts: found then', h.w.__webClientFixes.found.queryClient === true);
    h.server.resume = [];
    check('0.15 home-rows: rows restored before the cache was found: marked stale once it is, fetched anew', await h.row() === '' && h.client.fetched.length === 1);
    await wait(20);
    check('0.15 home-rows: ...counted', appliedCount(h.w, 'home-rows') === 1);
});
test('home-rows', async check => {
    // The fix failing on a row restored before the cache was found (here the row refusing to be marked stale): the
    // row as Jellyfin has it, nothing thrown, the failure listed, the next restored row (Next Up) marked all the
    // same, the rest of the fix hooked.
    const NEXT_UP = ['User', 'u1', 'NextUp', { limit: 24 }];
    const h = await homeRows(['home-rows'], {
        saved: watchingE1(), restoreFirst: true, renderLater: true,
        restored: client => {
            restoreQueries(client, [{ queryKey: NEXT_UP, state: { data: { Items: [] }, dataUpdatedAt: 980000, status: 'success', isInvalidated: false } }]);
            client.getQueryCache().find({ queryKey: RESUME }).invalidate = () => { throw new Error('no invalidate'); };
        }
    });
    const failed = h.w.__webClientFixes.failed, nextUp = h.client.getQueryCache().find({ queryKey: NEXT_UP });
    check('home-rows: the fix failing on a row restored before the cache was found: the row as Jellyfin has it, the failure listed, the next row marked, the rest hooked', h.w.__webClientFixes.found.queryClient === true && !h.resumeQuery().state.isInvalidated && nextUp.state.isInvalidated && h.client.invalidateQueries !== h.original.invalidateQueries && failed.includes('could not hook the home rows: no invalidate'), h.resumeQuery().state.isInvalidated + ' ' + nextUp.state.isInvalidated + ' ' + failed.join(' | '));
});
test('home-rows', async check => {
    const h = await homeRows([]);
    await h.row();
    h.server.resume = [];
    await h.statusChanged();
    h.tick(10000);
    check('0.15 home-rows: off: Jellyfin\'s cache shows the finished episode (the bug the fix is for)', await h.row() === 'e1' && h.client.getQueryCache().listeners.size === 0);
});
test('home-rows', async check => {
    // Every saved home row (Recently Added once per library, another user's too) is marked stale as it is restored;
    // the user's other queries and other keys aren't, nor is anything fetched then.
    const h = await homeRows(['home-rows']);
    const at = 980000, answer = queryKey => ({ queryKey, state: { data: { Items: [{ Id: 'x' }] }, dataUpdatedAt: at, status: 'success', isInvalidated: false } });
    const rows = [RESUME, ['User', 'u1', 'NextUp', { limit: 24 }], ['User', 'u1', 'LatestMedia', { parentId: 'films' }], ['User', 'u1', 'LatestMedia', { parentId: 'shows' }], ['User', 'u2', 'ResumeItems', { limit: 12 }]];
    const others = [['User', 'u1', 'Items', 'x'], ['User', 'u1', 'Views'], ['SystemInfo']];
    h.hydrate(rows.concat(others).map(answer));
    const stale = queryKey => h.client.getQueryCache().find({ queryKey }).state.isInvalidated;
    check('0.15 home-rows: every restored home row marked stale', rows.every(stale) && !h.client.fetched.length);
    check('0.15 home-rows: ...and nothing else', !others.some(stale));
});
test('home-rows', async check => {
    // A row watched by a useQuery (useResumeItems, which neither 12.4's home screen nor master's uses yet). Restored
    // as hydrate builds the query ('added'), or onto the query a useQuery built while the cache was being restored
    // (setState): marked stale either way, so mounting fetches it anew. Off, it shows the saved answer.
    const saved = { via: 'useQuery', saved: watchingE1(), resume: [] };
    const early = Object.assign({ observedFirst: true }, saved);
    const runs = await Promise.all([homeRows(['home-rows'], saved), homeRows(['home-rows'], early), homeRows([], saved), homeRows([], early)]);
    const shown = [];
    for (const h of runs) { shown.push(await h.row()); }
    await wait(20);
    const fetched = runs.map(h => h.client.fetched.length), counted = runs.map(h => appliedCount(h.w, 'home-rows'));
    check('0.15 home-rows: a useQuery mounting after the restore fetches the row anew, counted', shown[0] === '' && fetched[0] === 1 && counted[0] === 1, shown.join('|') + ' ' + fetched.join() + ' ' + counted.join());
    check('0.15 home-rows: ...and one built while the cache was being restored', shown[1] === '' && fetched[1] === 1 && counted[1] === 1, shown.join('|') + ' ' + fetched.join() + ' ' + counted.join());
    check('0.15 home-rows: off: a useQuery shows the saved answer (the bug the fix is for)', shown[2] === 'e1' && shown[3] === 'e1' && !fetched[2] && !fetched[3], shown.join('|') + ' ' + fetched.join());
    const h = runs[0];
    h.server.resume = watchingE1(); // started again elsewhere: a watch-status change
    h.tick(5000);
    await h.statusChanged();
    await wait(20);
    check('0.15 home-rows: a mounted useQuery\'s row marked stale on a watch-status change is refetched at once, counted', rowIds(h.resumeQuery().state.data) === 'e1' && h.client.fetched.length === 2 && appliedCount(h.w, 'home-rows') === 2, h.client.fetched.join());
});
test('home-rows', async check => {
    // Without the bug, nothing done: an answer saved already marked stale (Jellyfin fetches it anew itself), or the
    // home screen's fetch begun before the persister restored the cache (hydrate puts the saved answer on the query
    // being fetched, which goes on fetching: Jellyfin's answer replaces it).
    const runs = await Promise.all([
        homeRows(['home-rows'], { saved: watchingE1(), savedState: { isInvalidated: true }, resume: [] }),
        homeRows(['home-rows'], { saved: watchingE1(), loadFirst: true, resume: [] })
    ]);
    const [savedStale, underWay] = runs;
    check('0.15 home-rows: an answer saved marked stale: Jellyfin fetches it anew itself, not counted', await savedStale.row() === '' && savedStale.client.fetched.length === 1 && appliedCount(savedStale.w, 'home-rows') === 0);
    const q = underWay.resumeQuery();
    check('0.15 home-rows: a fetch under way as the cache is restored: the saved answer on it left alone', q.state.fetchStatus === 'fetching' && rowIds(q.state.data) === 'e1' && !q.state.isInvalidated, JSON.stringify(q.state));
    underWay.release();
    check('0.15 home-rows: ...Jellyfin\'s answer, one fetch, not counted', rowIds(await underWay.first) === '' && underWay.client.fetched.length === 1 && appliedCount(underWay.w, 'home-rows') === 0);
    check('0.15 home-rows: ...and cached from then on', await underWay.row() === '' && underWay.client.fetched.length === 1);
});
test('home-rows', async check => {
    // Checking an answer saved before the page loaded. Jellyfin would have shown it (younger than the row's staleTime
    // as it loads it) and it turns out out of date: the bug (and repaired, counted, as when on). The same answer:
    // nothing told. Jellyfin's own staleTime (0) making it stale: a clean pass, not counted. Past its minute (Jellyfin
    // fetches it anew anyway): nothing told.
    const variants = {
        'out of date': { resume: [] },
        'unchanged': {},
        'own staleTime': { resume: [], extra: { staleTime: 0 } },
        'past its minute': { resume: [], savedAgo: 70000 }
    };
    const names = Object.keys(variants);
    const runs = await Promise.all(names.map(n => homeRows('f=&c=home-rows', { saved: watchingE1(), resume: variants[n].resume, savedAgo: variants[n].savedAgo })));
    const shown = [];
    for (const [i, h] of runs.entries()) { shown.push(await h.row(variants[names[i]].extra)); }
    await wait(20);
    const told = runs.map(h => checksOf(h)), counted = runs.map(h => appliedCount(h.w, 'home-rows'));
    const by = name => names.indexOf(name), detail = told.join(' / ') + ' ' + counted.join();
    check('0.15 home-rows check: a restored answer Jellyfin would have shown, out of date, is the bug (repaired, counted)', told[by('out of date')] === 'home-rows:bug' && shown[by('out of date')] === '' && counted[by('out of date')] === 1, detail);
    check('0.15 home-rows check: ...the same answer: nothing told, not counted', told[by('unchanged')] === '' && counted[by('unchanged')] === 0, detail);
    check('0.15 home-rows check: Jellyfin\'s own staleTime making it stale: a clean pass, not counted', told[by('own staleTime')] === 'home-rows:clean' && shown[by('own staleTime')] === '' && counted[by('own staleTime')] === 0, detail);
    check('0.15 home-rows check: an answer past its minute: nothing told, not counted', told[by('past its minute')] === '' && shown[by('past its minute')] === '' && counted[by('past its minute')] === 0, detail);
});
test('home-rows', async check => {
    const h = await homeRows('f=&w=home-rows', { saved: watchingE1(), resume: [] });
    check('0.15 home-rows watch: a restored answer is left as Jellyfin has it: shown, nothing reported, still watching', await h.row() === 'e1' && !h.posts.length && modeOf(h.w, 'home-rows') === 'watch' && !h.resumeQuery().state.isInvalidated);
});
test('home-rows', async check => {
    const h = await homeRows('f=&c=home-rows');
    await h.row();
    h.userData(finished);
    await wait(JUDGED);
    check('0.15 home-rows check: a watch-status change that leaves the rows cached is the bug', checks(h.posts).includes('home-rows:bug') && h.handlers.length === 1, checksOf(h));
    h.userData([{ ItemId: 'e1', Played: false, PlaybackPositionTicks: 0 }]); // another change before the home screen fetched the rows this fix marked stale
    await wait(JUDGED);
    check('0.15 home-rows check: rows this fix marked stale aren\'t taken for Jellyfin\'s doing (no clean pass)', !checks(h.posts).includes('home-rows:clean'), checksOf(h));
});
test('home-rows', async check => {
    // A Jellyfin that marks the rows stale itself as it hears the change: its handler running after this script's,
    // or before it (bug review: the order handlers subscribed in isn't fixed).
    const runs = await Promise.all([homeRows('f=&c=home-rows'), homeRows('f=&c=home-rows')]);
    for (const [i, h] of runs.entries()) {
        await h.row();
        h.userData(finished, { also: ['User', 'u1', 'ResumeItems'], jellyfinFirst: i === 1 });
    }
    await wait(JUDGED);
    check('0.15 home-rows check: Jellyfin marking the rows stale itself is a clean pass', runs.every(h => checks(h.posts).includes('home-rows:clean') && !checks(h.posts).includes('home-rows:bug')), runs.map(h => checksOf(h)).join(' / '));
});
test('home-rows', async check => {
    // The favourite button marks ['User', id, 'Items'] stale itself (emby-ratingbutton.js) and the server's message
    // changes no watch state: not a watch-status change (bug review).
    const fave = async query => {
        const h = await homeRows(query);
        await h.row();
        await h.client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] });
        h.userData(favourite);
        await wait(JUDGED);
        return h;
    };
    const runs = await Promise.all([fave('f=&c=home-rows'), fave('f=&w=home-rows')]);
    const [checked, watched] = runs;
    check('0.15 home-rows check: a favourite isn\'t judged: nothing told', !checks(checked.posts).length, checksOf(checked));
    check('0.15 home-rows watch: ...nor reported, and the fix stays off', !watched.posts.length && modeOf(watched.w, 'home-rows') === 'watch', checksOf(watched));
    checked.server.resume = [];
    checked.tick(5000);
    check('0.15 home-rows check: ...the rows still marked stale as when on', await checked.row() === '' && checked.client.fetched.length === 2, checked.client.fetched.join());
});
test('home-rows', async check => {
    // Rows Jellyfin marked stale before the change for another reason: the image editor marks every query stale
    // (invalidateQueries(['User', id]): no filter in TanStack Query 5), saving the home screen settings every query
    // of the user's. That says nothing about watch-status changes (bug review). Nor does a row older than Jellyfin's
    // minute (it is fetched anew anyway), or an item nothing knew the watch state of.
    const before = async how => {
        const h = await homeRows('f=&c=home-rows');
        await h.row();
        if (how === 'image') { await h.client.invalidateQueries(['User', 'u1']); }
        if (how === 'settings') { await h.client.invalidateQueries({ queryKey: ['User', 'u1'] }); }
        h.tick(how === 'old' ? 70000 : 5000);
        h.userData(how === 'unknown' ? [{ ItemId: 'x9', Played: true, PlaybackPositionTicks: 0 }] : finished);
        await wait(JUDGED);
        return h;
    };
    const runs = await Promise.all(['image', 'settings', 'old', 'unknown'].map(before));
    check('0.15 home-rows check: rows already marked stale, a row past its minute, an unknown item: nothing told (no clean pass)', runs.every(h => !checks(h.posts).length), runs.map(h => checksOf(h)).join(' / '));
});
test('home-rows', async check => {
    // Jellyfin setting the rows' staleTime itself, read from the query's options as its fetch begins: a clean pass;
    // with a staleTime that serves the answer as long as the minute would, a watch-status change is judged by it.
    const [own, long] = await Promise.all([homeRows('f=&c=home-rows'), homeRows('f=&c=home-rows')]);
    await Promise.all([(async () => {
        await own.row({ staleTime: 0 });
        await wait(20);
        check('0.15 home-rows check: Jellyfin setting the rows\' staleTime itself is a clean pass', checks(own.posts).includes('home-rows:clean'), checksOf(own));
        own.userData(finished);
        await wait(JUDGED);
        check('0.15 home-rows check: ...rows always fetched anew aren\'t judged on a watch-status change (no bug)', !checks(own.posts).includes('home-rows:bug'), checksOf(own));
    })(), (async () => {
        await long.row({ staleTime: 300000 });
        long.tick(90000); // past jellyfin-web's minute, inside the row's own five
        long.userData(finished);
        await wait(JUDGED);
        check('0.15 home-rows check: a row Jellyfin keeps five minutes, left cached by a watch-status change after one: the bug', checks(long.posts).includes('home-rows:bug'), checksOf(long));
    })()]);
});
test('home-rows', async check => {
    const h = await homeRows('f=&w=home-rows');
    await h.row();
    h.server.resume = [];
    h.tick(5000);
    check('0.15 home-rows watch: off until the bug shows: Jellyfin\'s cache is used', await h.row() === 'e1');
    h.userData(finished);
    await wait(JUDGED);
    h.tick(5000);
    check('0.15 home-rows watch: the bug seen (reported), the fix is back: fetched fresh', checks(h.posts).includes('home-rows:bug') && modeOf(h.w, 'home-rows') === 'fix' && await h.row() === '', checksOf(h));
});
test('home-rows', async check => {
    // Every home row of the user cached (Recently Added once per library), with another query of theirs and another
    // user's row: TanStack Query goes through its whole cache for each invalidateQueries call (and again to refetch).
    const h = await homeRows(['home-rows']);
    const rows = [['User', 'u1', 'ResumeItems', { limit: 12 }], ['User', 'u1', 'NextUp', { limit: 24 }], ['User', 'u1', 'LatestMedia', { parentId: 'films' }], ['User', 'u1', 'LatestMedia', { parentId: 'shows' }]];
    const others = [['User', 'u1', 'Views'], ['User', 'u2', 'ResumeItems', { limit: 12 }]];
    for (const queryKey of rows.concat(others)) { await h.client.fetchQuery({ queryKey, queryFn: () => Promise.resolve({ Items: [{ Id: 'x' }] }) }); }
    await h.statusChanged();
    const stale = queryKey => h.client.getQueryCache().find({ queryKey }).state.isInvalidated;
    check('0.15 home-rows: a watch-status change marks the user\'s rows stale in one call, after Jellyfin\'s own', h.client.invalidations.length === 2 && rows.every(stale), JSON.stringify(h.client.invalidations.map(f => f.queryKey)));
    check('0.15 home-rows: ...and nothing else', !others.some(stale));
});
test('home-rows', async check => {
    // jellyfin-web master (jellyfin-web #8862) loads the rows with queryClient.query, which doesn't go through
    // fetchQuery: the rows are marked stale in the cache, whichever loads them.
    const h = await homeRows(['home-rows'], { via: 'query' });
    await h.row();
    h.server.resume = [];
    await h.statusChanged();
    h.tick(10000);
    check('home-rows: through query: refreshed within the minute, the finished episode gone', await h.row() === '' && h.client.fetched.length === 2, h.client.fetched.join());
    await wait(20);
    check('home-rows: ...counted', appliedCount(h.w, 'home-rows') === 1);
    const saved = await homeRows(['home-rows'], { via: 'query', saved: watchingE1(), resume: [] });
    check('home-rows: through query: the first load after a reload doesn\'t trust the saved answer', await saved.row() === '' && saved.client.fetched.length === 1);
    await wait(20);
    check('home-rows: ...counted', appliedCount(saved.w, 'home-rows') === 1);
});
test('home-rows', async check => {
    // query() with select answers with what select made of the data: what the row shows is told from the cache.
    const runs = await Promise.all([homeRows(['home-rows'], { via: 'query', saved: watchingE1() }), homeRows(['home-rows'], { via: 'query', saved: watchingE1(), resume: [] })]);
    const [same, changed] = runs;
    const ids = d => d.Items.map(i => i.Id);
    for (const h of runs) {
        await h.client.query({ queryKey: RESUME, queryFn: () => Promise.resolve({ Items: h.server.resume.slice() }), select: ids });
    }
    await wait(20);
    check('home-rows: query with select: an answer that changed nothing isn\'t counted, one that did is', !appliedCount(same.w, 'home-rows') && appliedCount(changed.w, 'home-rows') === 1, JSON.stringify(runs.map(h => h.w.__webClientFixes.applied)));
});
test('home-rows', async check => {
    // TanStack Query's next major drops fetchQuery: a client with query only is still found and hooked.
    const h = await homeRows(['home-rows'], { queryOnly: true });
    check('home-rows: a client without fetchQuery: found, its events listened to', h.client.fetchQuery === undefined && h.client.getQueryCache().listeners.size === 1);
    await h.row();
    h.server.resume = [];
    await h.statusChanged();
    h.tick(10000);
    check('home-rows: ...and the rows refreshed after a watch-status change', await h.row() === '' && h.client.fetched.length === 2, h.client.fetched.join());
});

test('home-rows', async check => {
    // Checking a restored row: a watch-status change heard after the page loaded, which this Jellyfin handles itself
    // (it marks the rows stale too), before the row loads. Its answer may have been right when restored, so the
    // fetch showing something else doesn't tell the restore's bug (bug review: it was reported as one).
    const h = await homeRows('f=&c=home-rows', { saved: watchingE1() });
    h.tick(3000);
    h.server.resume = [];
    h.userData(finished, { also: ['User', 'u1', 'ResumeItems'] });
    await wait(JUDGED);
    h.tick(2000);
    check('0.15 home-rows check: a restored row loaded after a watch-status change: fetched anew', await h.row() === '' && h.client.fetched.length === 1);
    await wait(20);
    check('0.15 home-rows check: ...not told as the restore\'s bug', !checks(h.posts).includes('home-rows:bug'), checksOf(h));
});
test('home-rows', async check => {
    // Saved before the device's clock was set back 30 s: stamped later than now, which Jellyfin counts fresh until
    // the clock catches up (bug review: only answers from before the page loaded were marked stale).
    const runs = await Promise.all([homeRows(['home-rows'], { saved: watchingE1(), savedAgo: -30000, resume: [] }), homeRows([], { saved: watchingE1(), savedAgo: -30000, resume: [] })]);
    const [on, off] = runs;
    check('0.15 home-rows: an answer stamped later than now is marked stale as it is restored', on.resumeQuery().state.isInvalidated === true && !on.client.fetched.length);
    check('0.15 home-rows: ...fetched anew on the first load', await on.row() === '' && on.client.fetched.length === 1);
    await wait(20);
    check('0.15 home-rows: ...counted', appliedCount(on.w, 'home-rows') === 1);
    check('0.15 home-rows: off: it is shown (the bug)', await off.row() === 'e1' && !off.client.fetched.length);
});
test('home-rows', async check => {
    // The cache cleared (signing out, a language change) while a watch-status change is judged: the rows' queries,
    // gone, still hold the answers they had, which says nothing about Jellyfin (bug review: taken for the bug, and
    // while watching that turned the fix back on).
    const runs = await Promise.all([homeRows('f=&c=home-rows'), homeRows('f=&w=home-rows')]);
    for (const h of runs) {
        await h.row();
        h.userData(finished);
        h.client.clear();
    }
    await wait(JUDGED);
    const [checked, watched] = runs;
    check('0.15 home-rows check: rows gone from the cache by the judgement: nothing told', !checks(checked.posts).length, checksOf(checked));
    check('0.15 home-rows watch: ...nor reported, and the fix stays off', !watched.posts.length && modeOf(watched.w, 'home-rows') === 'watch', checksOf(watched));
});
test('home-rows', async check => {
    // A Jellyfin whose client sets no staleTime: TanStack Query counts every answer stale at once, so the rows are
    // fetched anew on every load (bug review: taken for a minute's).
    const noStaleTime = { staleTime: undefined };
    const runs = await Promise.all([homeRows('f=&c=home-rows', { queries: noStaleTime }), homeRows(['home-rows'], { queries: noStaleTime })]);
    const [checked, on] = runs;
    await checked.row();
    checked.userData(finished);
    await wait(JUDGED);
    check('0.15 home-rows check: rows Jellyfin fetches anew every time aren\'t judged: no bug', !checks(checked.posts).includes('home-rows:bug'), checksOf(checked));
    await on.row();
    on.server.resume = [];
    await on.statusChanged();
    check('0.15 home-rows: ...and their fetch after this fix marks them stale isn\'t counted as stepping in', await on.row() === '' && on.client.fetched.length === 2, on.client.fetched.join());
    await wait(20);
    check('0.15 home-rows: ...not counted', appliedCount(on.w, 'home-rows') === 0);
});
test('home-rows', async check => {
    // A cached row whose Items isn't a list: marking the rows stale runs inside Jellyfin's own invalidateQueries
    // call, which must still return (bug review: what the row showed was read as a list, and threw).
    const h = await homeRows(['home-rows']);
    await h.client.fetchQuery({ queryKey: RESUME, queryFn: () => Promise.resolve({ Items: { e1: {} } }) });
    let threw = null;
    try {
        await h.statusChanged();
    } catch (e) {
        threw = e;
    }
    check('0.15 home-rows: an answer whose Items isn\'t a list: Jellyfin\'s invalidateQueries returns, the row marked stale', !threw && h.resumeQuery().state.isInvalidated === true, String(threw));
});
