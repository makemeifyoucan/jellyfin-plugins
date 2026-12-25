// ================================================================ home-empty (not reported)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, coreOf, jellyfinQueries, mountQuery, renderReact, setup, test, wait
} = require('../shared');

// jellyfin-web's query cache (jellyfinQueries) as far as a cancelled fetch goes: a call joining a query's fetch gets
// the fetch's own promise, which, cancelled with revert as the last watcher goes (Query.removeObserver, when the
// query function read its signal; without, only its retries stop), rejects with the CancelledError, while the call
// that started the fetch gets the answer the query had; a sign-out's removal cancels it silently.
// The phone back from a landscape video: the user views (['User', <id>, 'Views', ...]) answered 70 s ago and watched
// by the fixed side menu, which fetches them again as home is rebuilt; home (loadSections) waits on them through
// opts.via ('fetchQuery', 12.4, or 'query', master); the phone turns upright and the fixed menu goes (opts.swiped:
// the swiped menu's list mounts at once, fetching too; by default it isn't mounted while closed). The page loads at
// 1000 s. load(): home's call, its outcome kept; turn(): the menu swapping; requests: the server's, each held
// ({ aborted, answer, fail }) until answer(i) answers it; scans(): how often the cache was searched (find, findAll)
// rather than looked up by hash, by anyone: TanStack's own invalidate, cancel and remove search it too, and none of
// those run here unless a test makes them. opts.views: more of the views query's options; opts.noSignal: a query function
// that doesn't read its signal; opts.revertJoined: a TanStack that gives a joined call the answer the query went
// back to (one that fixed the bug).
const USER = 'bbbb2222bbbb2222bbbb2222bbbb2222';
const VIEWS = ['User', USER, 'Views', { userId: USER }];
const views = () => ({ Items: [{ Id: 'movies', Name: 'Movies' }] });
async function homeEmpty(fixes, opts = {}) {
    const clock = 1000000;
    const s = await setup(fixes, { react: true, before: win => { win.Date.now = () => clock; } });
    const client = jellyfinQueries(s.w, { master: opts.via === 'query' }), cache = client.getQueryCache(), requests = [];
    if (opts.revertJoined) {
        const own = client.fetchQuery, { isCancelledError } = coreOf.get(client);
        client.fetchQuery = function (o) {
            return own.apply(this, arguments).catch(e => {
                const data = this.getQueryData(o.queryKey);
                if (isCancelledError(e) && e.revert && data !== undefined) { return data; }
                throw e;
            });
        };
    }
    const original = { fetchQuery: client.fetchQuery, query: client.query };
    let scans = 0;
    ['find', 'findAll'].forEach(name => { const own = cache[name]; cache[name] = function () { scans++; return own.apply(this, arguments); }; });
    const request = context => new Promise((answer, fail) => {
        const req = { aborted: false, answer, fail };
        if (!opts.noSignal) { context.signal.addEventListener('abort', () => { req.aborted = true; }); }
        requests.push(req);
    });
    const viewsOptions = (extra = {}) => Object.assign({ queryKey: VIEWS, queryFn: request }, opts.views, extra);
    client.setQueryData(VIEWS, { Items: [{ Id: 'old', Name: 'Old' }] }, { updatedAt: clock - (opts.ago === undefined ? 70000 : opts.ago) });
    renderReact(s.w, client);
    await wait(20);
    let menu = opts.noMenu ? null : mountQuery(client, viewsOptions());
    const outcome = { settled: false };
    const load = (extra = {}) => {
        const via = opts.via || 'fetchQuery';
        client[via](viewsOptions(extra)).then(data => { Object.assign(outcome, { settled: true, data }); },
            error => { Object.assign(outcome, { settled: true, error }); });
    };
    const turn = () => {
        if (menu) { menu(); }
        menu = opts.swiped ? mountQuery(client, viewsOptions()) : null;
    };
    const answer = i => { requests[i].answer(views()); };
    const shown = () => (outcome.data && outcome.data.Items ? outcome.data.Items.map(v => v.Id).join() : outcome.data);
    const count = () => appliedCount(s.w, 'home-empty');
    return Object.assign(s, { client, original, requests, load, turn, answer, outcome, shown, count, scans: () => scans, mount: () => { menu = mountQuery(client, viewsOptions()); } });
}
const cancelledAt = o => !!o.error && o.error.message === 'CancelledError';
test('home-empty', async check => {
    const h = await homeEmpty(['home-empty']);
    check('0.17.2 home-empty: the query cache found, its events listened to, fetchQuery wrapped (12.4\'s client has no query)', h.w.__webClientFixes.found.queryClient === true &&
        h.client.getQueryCache().listeners.size === 1 && h.client.fetchQuery !== h.original.fetchQuery && h.client.query === undefined);
    check('0.17.2 home-empty: the menu fetches the stale list as home comes back', h.requests.length === 1);
    h.load();
    h.turn();
    await wait(10);
    check('0.17.2 home-empty: the menu going cancels the fetch home joined (request aborted): home\'s call made again, a new request', h.requests[0].aborted && h.requests.length === 2 && !h.outcome.settled);
    h.answer(1);
    await wait(10);
    check('0.17.2 home-empty: ...whose answer home gets', h.shown() === 'movies' && !h.outcome.error);
    check('0.17.2 home-empty: counted once, naming the query', h.count() === 1 && /^fetched User Views again/.test(appliedDetails(h.w, 'home-empty')[0]), appliedDetails(h.w, 'home-empty')[0]);
    check('0.17.2 home-empty: the query looked up by its hash, not by a scan of the cache', h.scans() === 0);
    check('0.17.2 home-empty: nothing reported as a check while simply on', !checks(h.posts).length);
});
test('home-empty', async check => {
    const h = await homeEmpty([]);
    h.load();
    h.turn();
    await wait(10);
    check('0.17.2 home-empty: off: home\'s call rejects with the CancelledError (the bug the fix is for), nothing fetched again', cancelledAt(h.outcome) && h.requests.length === 1);
    check('0.17.2 home-empty: off: nothing wrapped or listened to', h.client.fetchQuery === h.original.fetchQuery && h.client.query === h.original.query && !h.client.getQueryCache().listeners.size);
});
test('home-empty', async check => {
    const h = await homeEmpty(['home-empty'], { swiped: true });
    h.load();
    h.turn();
    await wait(10);
    check('0.17.2 home-empty: the swiped menu mounting fetches at once: home\'s call made again joins its fetch (no third request)', h.requests.length === 2 && h.requests[0].aborted && !h.requests[1].aborted);
    h.answer(1);
    await wait(10);
    check('0.17.2 home-empty: ...and gets its answer, counted', h.shown() === 'movies' && h.count() === 1);
});
test('home-empty', async check => {
    const h = await homeEmpty(['home-empty'], { via: 'query' });
    check('0.17.2 home-empty: master\'s client: fetchQuery and query both wrapped', h.client.fetchQuery !== h.original.fetchQuery && h.client.query !== h.original.query);
    h.load({ select: d => ({ Items: d.Items.concat([{ Id: 'selected' }]) }) });
    h.turn();
    await wait(10);
    h.answer(1);
    await wait(10);
    check('0.17.2 home-empty: master\'s queryClient.query: made again too, with its select', h.shown() === 'movies,selected' && h.count() === 1);
});
test('home-empty', async check => {
    // The phone turning four times, each new fetch cancelled in turn by the menu swapping back.
    const h = await homeEmpty(['home-empty'], { swiped: true });
    h.load();
    for (let i = 0; i < 4; i++) { h.turn(); await wait(10); }
    check('0.17.2 home-empty: made again three times at most, then the CancelledError is Jellyfin\'s', cancelledAt(h.outcome) && h.count() === 3);
});
test('home-empty', async check => {
    // Home starting the fetch itself (nothing fetching yet), a watcher coming and going while it waits.
    const h = await homeEmpty(['home-empty'], { noMenu: true });
    h.load();
    h.mount();
    h.turn();
    await wait(10);
    check('0.17.2 home-empty: a call that started the fetch gets the answer the query had: left alone, not counted', h.shown() === 'old' && h.requests.length === 1 && h.count() === 0);
});
test('home-empty', async check => {
    const h = await homeEmpty(['home-empty']);
    h.load();
    h.client.removeQueries({ queryKey: VIEWS });
    await wait(10);
    check('0.17.2 home-empty: a sign-out removing the query (silent cancel, watchers still there): the rejection is Jellyfin\'s', cancelledAt(h.outcome) && h.outcome.error.silent && h.requests.length === 1 && h.count() === 0);
});
test('home-empty', async check => {
    const h = await homeEmpty(['home-empty'], { views: { retry: false } }); // (the failure at once, not after two retries)
    h.load();
    h.requests[0].fail(new Error('Request failed with status code 500'));
    await wait(10);
    check('0.17.2 home-empty: any other failure is Jellyfin\'s, not made again', h.outcome.error && h.outcome.error.message.includes('500') && h.requests.length === 1 && h.count() === 0);
});
test('home-empty', async check => {
    const h = await homeEmpty(['home-empty'], { ago: 10000 });
    h.load();
    await wait(10);
    check('0.17.2 home-empty: a list under a minute old: answered from the cache, nothing fetched', h.shown() === 'old' && h.requests.length === 0);
});
test('home-empty', async check => {
    const runs = await Promise.all([homeEmpty('f=&c=home-empty'), homeEmpty('f=&c=home-empty', { revertJoined: true }), homeEmpty('f=&w=home-empty'), homeEmpty('f=&c=home-empty', { noSignal: true })]);
    runs.forEach(h => { h.load(); h.turn(); });
    await wait(10);
    runs.forEach(h => h.answer(h.requests.length - 1));
    await wait(10);
    const [bugged, fixed, watched, unsignalled] = runs;
    check('0.17.2 home-empty: checking: the CancelledError reported as the bug, the call made again', checksOf(bugged) === 'home-empty:bug' && bugged.shown() === 'movies' && bugged.count() === 1, checksOf(bugged));
    check('0.17.2 home-empty: checking: a TanStack answering the joined call after the cancel: a clean pass, nothing made again', checksOf(fixed) === 'home-empty:clean' && fixed.shown() === 'old' && fixed.count() === 0, checksOf(fixed));
    check('0.17.2 home-empty: watching: the bug reported, and the call made again from then on', checksOf(watched) === 'home-empty:bug' && watched.shown() === 'movies' && watched.count() === 1, checksOf(watched));
    check('0.17.2 home-empty: checking: a fetch that goes on when its last watcher goes (query function without the signal): not the situation, nothing reported', !checks(unsignalled.posts).length && unsignalled.shown() === 'movies' && unsignalled.requests.length === 1, checksOf(unsignalled));
});
test('home-empty', async check => {
    // With home-rows on too: both find the cache; home-rows still leaves fetchQuery and query to home-empty.
    const h = await homeEmpty(['home-rows', 'home-empty']);
    h.load();
    h.turn();
    await wait(10);
    h.answer(1);
    await wait(10);
    check('0.17.2 home-empty: with home-rows on too, home\'s call still made again, through one query cache listener for both', h.shown() === 'movies' && h.count() === 1 && h.client.getQueryCache().listeners.size === 1);
});
