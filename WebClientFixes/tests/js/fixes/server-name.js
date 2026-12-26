// ================================================================ server-name (jellyfin-web #8753)
'use strict';
const {
    appliedCount, checksOf, coreOf, jellyfinEvents, jellyfinQueries, logDetail, modeOf, renderReact, restoreQueries,
    setup, test, wait
} = require('../shared');

// jellyfin-web 12.4's query cache (jellyfinQueries): a refused fetch marks its query stale, then the 401 handler's
// setQueryData(key, null) stores a manual 'success' stamped now and no longer marked stale (opts.unauthorized: what a
// Jellyfin with another handler does instead; opts.queries: more default query options). saved(): what the persister
// writes to IndexedDB (dehydrate: the successes, state as it is, isInvalidated included), which reload() restores.
// Signing out and back in with the modern layout's toolbar mounted throughout. show(): ServerButton.tsx with
// useSystemInfo, enabled while there's an api (its token), fetching ['SystemInfo'] when stale, showing
// `systemInfo?.ServerName || 'Jellyfin'`; the server answers GET /System/Info for the token it holds, and refuses
// others with opts.refusal (401). signOut(): Dashboard.logout: the server revokes the token, the cache is cleared,
// and the toolbar renders once more with the old api (the query it builds anew is fetched) before it is disabled.
const SYSTEM_INFO = ['SystemInfo'];
async function signInAgain(fixes, opts = {}) {
    let clock = 5000000;
    const s = await setup(fixes, { react: true, before: win => { win.Date.now = () => clock; } });
    const client = jellyfinQueries(s.w, { unauthorized: opts.unauthorized, queries: opts.queries }), { dehydrate } = coreOf.get(client);
    const original = { setQueryData: client.setQueryData, fetchQuery: client.fetchQuery, invalidateQueries: client.invalidateQueries, cancelQueries: client.cancelQueries };
    renderReact(s.w, client);
    await wait(20);
    const server = { token: null, requests: 0 };
    let api = null;
    const getInfo = token => () => {
        server.requests++;
        return token === server.token ? Promise.resolve({ ServerName: 'Living Room', Version: '12.4.0' }) : Promise.reject({ response: { status: opts.refusal || 401 } });
    };
    const show = async (c = client, token = api) => {
        if (token) { await c.fetchQuery({ queryKey: SYSTEM_INFO, queryFn: getInfo(token) }).catch(() => {}); }
        await wait(0);
        const q = c.getQueryCache().find({ queryKey: SYSTEM_INFO });
        return (q && q.state.data && q.state.data.ServerName) || 'Jellyfin';
    };
    const signIn = token => { server.token = api = token; return show(); };
    const signOut = async () => {
        server.token = null;
        client.clear();
        await show();
        api = null;
    };
    const systemInfo = () => client.getQueryCache().find({ queryKey: SYSTEM_INFO });
    const saved = () => dehydrate(client).queries;
    const reload = token => { // the page reloaded: the cache as saved, the toolbar mounting signed in
        const c = jellyfinQueries(s.w);
        restoreQueries(c, saved());
        server.token = token;
        return show(c, token);
    };
    // Signed in, signed out, and in again 5 s later: the name the toolbar shows then.
    const cycle = async () => {
        await signIn('t1');
        await signOut();
        await wait(0);
        clock += 5000;
        return signIn('t2');
    };
    // A fetch however fresh the answer (an observer refetching).
    const fetch = (key, queryFn) => client.fetchQuery({ queryKey: key, queryFn, staleTime: 0 });
    return Object.assign(s, { client, original, server, signIn, signOut, show, saved, reload, systemInfo, cycle, fetch, tick: ms => { clock += ms; } });
}
// Jellyfins that handle a refused query their own way, and another refusal than 401 (retried twice, as jellyfin-web
// retries it, but at once rather than 1 s and 2 s apart).
const REFUSALS = {
    'left failed': { unauthorized: () => {} },
    'null marked stale by Jellyfin': { unauthorized: (c, key) => { c.setQueryData(key, null); c.getQueryCache().find({ queryKey: key }).invalidate(); } },
    'null stamped old': { unauthorized: (c, key) => c.setQueryData(key, null, { updatedAt: 0 }) },
    'removed': { unauthorized: (c, key) => c.removeQueries({ queryKey: key }) },
    'refused with 500': { refusal: 500, queries: { retryDelay: 0 } }
};
test('server-name', async check => {
    const n = await signInAgain(['server-name']);
    check('0.16 server-name: signed in, the toolbar shows the server\'s name', await n.signIn('t1') === 'Living Room' && n.server.requests === 1);
    n.tick(1000);
    await n.signOut();
    await wait(0);
    const q = n.systemInfo();
    check('0.16 server-name: signing out: the toolbar\'s fetch with the revoked token is refused (401)', n.server.requests === 2 && q.state.errorUpdatedAt > 0);
    check('0.16 server-name: ...Jellyfin\'s null stays, marked stale', q.state.status === 'success' && q.state.data === null && q.state.isInvalidated === true, JSON.stringify(q.state));
    check('0.16 server-name: ...counted, naming the query', appliedCount(n.w, 'server-name') === 1 && /^SystemInfo: /.test(logDetail(n.w, 0)), JSON.stringify(n.w.__webClientFixes.log));
    check('0.16 server-name: ...saved stale, so a reload within the minute fetches it', n.saved().some(d => d.queryKey[0] === 'SystemInfo' && d.state.data === null && d.state.isInvalidated) && await n.reload('t2') === 'Living Room');
    n.tick(5000);
    check('0.16 server-name: signing back in within the minute fetches the server\'s name again', await n.signIn('t3') === 'Living Room' && n.server.requests === 4, String(n.server.requests));
    check('0.16 server-name: nothing of jellyfin-web\'s wrapped: the query cache\'s events are listened to', Object.keys(n.original).every(k => n.client[k] === n.original[k]) && n.client.getQueryCache().listeners.size === 1);
});
test('server-name', async check => {
    const n = await signInAgain([]);
    await n.signIn('t1');
    n.tick(1000);
    await n.signOut();
    await wait(0);
    check('0.16 server-name: off: the query cache isn\'t listened to', n.client.getQueryCache().listeners.size === 0);
    check('0.16 server-name: off: the null is saved as a fresh answer, and a reload within the minute shows "Jellyfin" (the bug the fix is for)', n.saved().some(d => d.queryKey[0] === 'SystemInfo' && d.state.data === null && !d.state.isInvalidated) && await n.reload('t2') === 'Jellyfin');
    n.tick(5000);
    check('0.16 server-name: off: signing back in shows "Jellyfin", nothing fetched (the bug)', await n.signIn('t3') === 'Jellyfin' && n.server.requests === 2, String(n.server.requests));
});
test('server-name', async check => {
    // No bug to repair: another refusal (500); a Jellyfin that leaves the refused query failed, or writes its null
    // and marks it stale itself, or stamps it old. Each still fetches the name at the next sign-in.
    const runs = await Promise.all(['refused with 500', 'left failed', 'null marked stale by Jellyfin', 'null stamped old'].map(async name => {
        const n = await signInAgain(['server-name'], REFUSALS[name]);
        n.name = await n.cycle();
        return n;
    }));
    check('0.16 server-name: without the bug: nothing done', runs.every(n => appliedCount(n.w, 'server-name') === 0), runs.map(n => appliedCount(n.w, 'server-name')).join());
    check('0.16 server-name: ...and the name comes back by itself', runs.every(n => n.name === 'Living Room'), runs.map(n => n.name).join());
});
test('server-name', async check => {
    // Any query refused while signing out, not only SystemInfo: the user's libraries (/UserViews) too. A successful
    // fetch, and a malformed event, are let be.
    const n = await signInAgain(['server-name']);
    const views = ['User', 'f00d0000-0000-0000-0000-000000000001', 'Views'];
    await n.fetch(views, () => Promise.resolve({ Items: [{ Id: 'films' }] }));
    await n.fetch(views, () => Promise.reject({ status: 401 })).catch(() => {});
    await wait(0);
    const q = n.client.getQueryCache().find({ queryKey: views });
    check('0.16 server-name: a user-scoped query refused (401 in .status): marked stale too, named without the id', q.state.data === null && q.state.isInvalidated && /^User Views: /.test(logDetail(n.w, 0)), JSON.stringify(n.w.__webClientFixes.log));
    let threw = null;
    try {
        n.client.getQueryCache().listeners.forEach(l => l({ type: 'updated', action: { type: 'error', error: { statusCode: 401 } }, query: {} }));
        n.client.getQueryCache().listeners.forEach(l => l(null));
        await wait(0);
    } catch (e) { threw = e; }
    check('0.16 server-name: a malformed event: nothing thrown into jellyfin-web, nothing done', !threw && appliedCount(n.w, 'server-name') === 1, String(threw));
});
test('server-name', async check => {
    // Checking after an upgrade: jellyfin-web 12.4, and Jellyfins that handle the refusal differently.
    const variants = Object.assign({ '12.4': {} }, REFUSALS);
    const names = Object.keys(variants);
    const runs = await Promise.all(names.map(async name => {
        const n = await signInAgain('f=&c=server-name', variants[name]);
        n.name = await n.cycle();
        return n;
    }));
    const told = runs.map(n => checksOf(n));
    const byName = name => told[names.indexOf(name)];
    check('0.16 server-name check: 12.4\'s fresh null is the bug, and repaired', byName('12.4') === 'server-name:bug' && runs[names.indexOf('12.4')].name === 'Living Room' && appliedCount(runs[names.indexOf('12.4')].w, 'server-name') === 1, told.join(' / '));
    check('0.16 server-name check: a refused query Jellyfin leaves stale (failed, marked stale, stamped old) is a clean pass', ['left failed', 'null marked stale by Jellyfin', 'null stamped old'].every(name => byName(name) === 'server-name:clean'), told.join(' / '));
    check('0.16 server-name check: one Jellyfin\'s handler removes (the fix its comment intends) is a clean pass too', byName('removed') === 'server-name:clean', told.join(' / '));
    check('0.16 server-name check: another refusal tells nothing', byName('refused with 500') === '', told.join(' / '));
    runs.forEach(n => n.w.close());
    // A refusal heard for a query the cache no longer holds (cleared before it): nothing to tell from.
    const gone = await signInAgain('f=&c=server-name');
    gone.client.getQueryCache().listeners.forEach(l => l({ type: 'updated', action: { type: 'error', error: { status: 401 } }, query: { queryKey: ['Gone'], queryHash: '["Gone"]', state: { status: 'error', errorUpdatedAt: 1 } } }));
    await wait(0);
    check('0.16 server-name check: a query refused after leaving the cache tells nothing', checksOf(gone) === '', checksOf(gone));
});
test('server-name', async check => {
    // The refusal comes once the sign-out is done: it is the word of the user who signed out, sent when they sign
    // back in, though nothing else of theirs was told on the page.
    const n = await signInAgain('f=&c=server-name', REFUSALS['left failed']), api = n.w.ApiClient;
    n.w.Events = jellyfinEvents();
    const user = id => { api.getCurrentUserId = () => id; api.accessToken = () => id; if (id) { n.w.Events.trigger({}, 'localusersignedin', [{ Id: id }]); } };
    user('kid');
    await n.signIn('t1');
    n.tick(1000);
    user(null);
    await n.signOut();
    await wait(1000);
    const signedOut = checksOf(n);
    user('kid');
    await wait(5000);
    check('said: server-name: a clean pass seen just after a sign-out is the word of who signed out: sent once they are back', signedOut === '' && checksOf(n) === 'server-name:clean', signedOut + ' ' + checksOf(n));
});
test('server-name', async check => {
    const runs = await Promise.all([signInAgain('f=&w=server-name', { unauthorized: () => {} }), signInAgain('f=&w=server-name')]);
    const [fixed, buggy] = runs;
    for (const n of runs) {
        n.name = await n.cycle();
    }
    check('0.16 server-name watch: a Jellyfin without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'server-name') === 'watch' && appliedCount(fixed.w, 'server-name') === 0 && fixed.name === 'Living Room');
    check('0.16 server-name watch: the bug reported, the fix back on, and the null marked stale', checksOf(buggy) === 'server-name:bug' && modeOf(buggy.w, 'server-name') === 'fix' && appliedCount(buggy.w, 'server-name') === 1 && buggy.name === 'Living Room', checksOf(buggy));
});

test('server-name', async check => {
    // The fix failing as it marks the refused query stale (here the query refusing it): Jellyfin's null as it left
    // it, the failure listed.
    const n = await signInAgain(['server-name']);
    await n.signIn('t1');
    n.client.getQueryCache().subscribe(e => { if (e.type === 'added') { e.query.invalidate = () => { throw new Error('no invalidate'); }; } });
    n.tick(1000);
    await n.signOut();
    await wait(0);
    const q = n.systemInfo(), failed = n.w.__webClientFixes.failed;
    check('server-name: the fix failing as it marks the refused query stale: Jellyfin\'s null left fresh, nothing counted, the failure listed', q.state.data === null && !q.state.isInvalidated && !appliedCount(n.w, 'server-name') && failed.includes('could not hook the query cache: no invalidate'), JSON.stringify(q.state) + ' ' + failed.join(' | '));
});
