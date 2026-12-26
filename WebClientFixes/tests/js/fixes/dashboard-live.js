// ================================================================ dashboard-live (jellyfin-web #7561)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, coreOf, jellyfinQueries, modeOf, mountQuery, refuseInvalidate,
    renderReact, setup, test, throws, wait
} = require('../shared');

// The dashboard home as jellyfin-web 12.4 has it, as far as its live lists go. The SDK's Api (@jellyfin/sdk 1.0.2):
// subscribe(types, fn) keeps each type's handlers in order, sending <type>Start to the server for a type's first
// (Sessions, ActivityLogEntry) and <type>Stop when its last goes; jellyfin-web's ApiClient.subscribe is that method
// bound as the ApiClient is made (ServerConnections' apiclientcreated), before window.ApiClient is set, which
// happens after this script starts. The query cache: jellyfin-web's (jellyfinQueries), the widgets' useQuery hooks
// mounting on it (mountQuery); fetches(key): how often a query's fetch was answered; writes(key): how often
// setQueryData wrote it (the cache's 'updated' events with a manual 'success').
// The Devices widget (useLiveSessions): ['Sessions', { activeWithinSeconds: 960 }] fetched (the server's sessions
// active within 960 s), then each Sessions message's sessions that filterSessions keeps merged in by DeviceId
// (opts.fixed: a jellyfin-web taking the card list from them, cards in their order, as jellyfin-web #8893 would;
// opts.active: a jellyfin-web whose filter keeps sessions active within that many seconds, not 95; opts.updater: one
// handing setQueryData an updater instead of reading the list with getQueryData).
// The Activity and Alerts widgets (useLogEntries): fetched as they mount (opts.fixedActivity: a jellyfin-web that
// subscribes to ActivityLogEntry and marks them stale). The server: server.sessions, every session it has (each
// message has them all; push() sends one), and newEntry(), an activity entry and the message to those subscribed.
const SESSIONS_KEY = ['Sessions', { activeWithinSeconds: 960 }];
// An ISO date s seconds ago, with the server's seven-digit fraction.
const secondsAgo = s => new Date(Date.now() - s * 1000).toISOString().replace('Z', '4567Z');
const liveSession = (id, device, o = {}) => Object.assign({ Id: id, DeviceId: device, DeviceName: device, Client: 'Jellyfin Web', UserId: o.user || 'u1', LastActivityDate: secondsAgo(o.ago || 2) },
    o.playing ? { NowPlayingItem: { Id: 'i' + id, Name: 'Movie ' + id } } : {});
function sdkApi() {
    const handlers = new Map(), sent = [], STARTS = ['Sessions', 'ActivityLogEntry'];
    class Api {
        subscribe(types, onMessage) {
            for (const t of types) {
                const isNew = !handlers.has(t);
                if (isNew) { handlers.set(t, []); }
                handlers.get(t).push(onMessage);
                if (isNew && STARTS.includes(t)) { sent.push(t + 'Start'); }
            }
            return () => {
                for (const t of types) {
                    const h = handlers.get(t);
                    if (!h) { continue; }
                    if (h.indexOf(onMessage) !== -1) { h.splice(h.indexOf(onMessage), 1); }
                    if (!h.length) { handlers.delete(t); if (STARTS.includes(t)) { sent.push(t + 'Stop'); } }
                }
            };
        }
    }
    return { Api, api: new Api(), handlers, sent, deliver: msg => (handlers.get(msg.MessageType) || []).forEach(h => h(msg)) };
}
async function dashboardHome(fixes, opts = {}) {
    const server = {
        sessions: opts.sessions || [liveSession('s1', 'tv', { playing: true }), liveSession('s2', 'phone', { playing: true }), liveSession('s3', 'laptop')],
        entries: [{ Id: 1, Name: 'bob signed in', UserId: 'u1' }, { Id: 2, Name: 'a task failed' }], refuse: false
    };
    let entryId = 2;
    const s = await setup(fixes, { hash: opts.hash || '#/dashboard', apiClient: false, react: true });
    const socket = sdkApi();
    const original = socket.Api.prototype.subscribe;
    const apiClient = {
        accessToken: () => 'token', getCurrentUserId: () => 'user', getUrl: p => 'http://srv/' + p,
        ajax(req) { s.posts.push({ url: req.url, body: JSON.parse(req.data) }); return Promise.resolve(); }
    };
    const sdkLater = () => { apiClient._sdk = socket.api; apiClient.subscribe = socket.api.subscribe.bind(socket.api); };
    if (!opts.sdkLater) { sdkLater(); }
    s.w.ApiClient = apiClient;
    if (opts.sdkLater) { sdkLater(); }
    const client = jellyfinQueries(s.w, { queries: opts.queries }), written = [], { hashKey } = coreOf.get(client), same = key => k => hashKey(k) === hashKey(key);
    client.getQueryCache().subscribe(({ type, query, action }) => { if (type === 'updated' && action.type === 'success' && action.manual) { written.push(query.queryKey); } });
    renderReact(s.w, client);
    await wait(20);
    const copy = list => list.map(x => Object.assign({}, x));
    const kept = list => list.filter(x => x.LastActivityDate && Date.parse(x.LastActivityDate) >= Date.now() - (opts.active || 95) * 1000 && (x.NowPlayingItem || x.UserId));
    const updateSessions = (list, data) => {
        const sessions = kept(list);
        if (opts.fixed) {
            const ids = (data || []).map(x => x.Id);
            return sessions.filter(x => ids.includes(x.Id)).sort((a, b) => ids.indexOf(a.Id) - ids.indexOf(b.Id)).concat(sessions.filter(x => !ids.includes(x.Id)));
        }
        if (!data) { return sessions; }
        const current = [...data];
        for (const x of sessions) {
            const i = current.findIndex(v => v.DeviceId === x.DeviceId);
            if (i === -1) { current.push(x); } else { current[i] = x; }
        }
        return current;
    };
    const mounted = [];
    const mountDevices = () => {
        mounted.push(mountQuery(client, { queryKey: SESSIONS_KEY, queryFn: () => Promise.resolve(copy(server.sessions.filter(x => Date.now() - Date.parse(x.LastActivityDate) < 960000))) }));
        mounted.push(socket.api.subscribe(['Sessions'], ({ Data }) => {
            client.setQueryData(SESSIONS_KEY, opts.updater ? data => updateSessions(Data ?? [], data) : updateSessions(Data ?? [], client.getQueryData(SESSIONS_KEY)));
        }));
    };
    const ACTIVITY = ['ActivityLogEntries', { startIndex: 0, limit: 7, minDate: secondsAgo(86400), hasUserId: true }];
    const ALERTS = ['ActivityLogEntries', { startIndex: 0, limit: 4, minDate: secondsAgo(604800), hasUserId: false }];
    const logEntries = withUser => () => (server.refuse ? Promise.reject({ response: { status: 403 } }) : Promise.resolve({ Items: copy(server.entries.filter(e => !!e.UserId === withUser)) }));
    const mountActivity = () => {
        mounted.push(mountQuery(client, { queryKey: ACTIVITY, queryFn: logEntries(true) }), mountQuery(client, { queryKey: ALERTS, queryFn: logEntries(false) }));
        if (opts.fixedActivity) { mounted.push(socket.api.subscribe(['ActivityLogEntry'], () => client.invalidateQueries({ queryKey: ['ActivityLogEntries'] }))); }
    };
    if (opts.mount !== false) {
        mountDevices();
        mountActivity();
        await wait(20);
    }
    const push = (list = server.sessions) => socket.deliver({ MessageType: 'Sessions', Data: copy(list) });
    const end = id => { server.sessions = server.sessions.filter(x => x.Id !== id); push(); }; // the server ends a session
    const newEntry = (withUser = true) => {
        server.entries.unshift(Object.assign({ Id: ++entryId, Name: 'entry ' + entryId }, withUser ? { UserId: 'u2' } : {}));
        socket.deliver({ MessageType: 'ActivityLogEntry', Data: [] });
    };
    const leave = (hash = '#/dashboard/users') => { s.w.location.hash = hash; mounted.splice(0).forEach(f => f()); };
    const cards = () => (client.getQueryData(SESSIONS_KEY) || []).map(x => x.Id).join(',');
    const shown = key => { const data = client.getQueryData(key); return data ? data.Items.map(e => e.Id).join(',') : ''; };
    const ours = () => client.invalidations.filter(f => f.predicate).length; // the fix's own refetches
    return Object.assign(s, {
        server, socket, original, client, apiClient, mountDevices, mountActivity, push, end, newEntry, leave, cards, ours, ACTIVITY, ALERTS,
        fetches: key => client.fetched.filter(same(key)).length, writes: key => written.filter(same(key)).length,
        activity: () => shown(ACTIVITY), alerts: () => shown(ALERTS), count: () => appliedCount(s.w, 'dashboard-live'), details: () => appliedDetails(s.w, 'dashboard-live')
    });
}
const ACTIVITY_JUDGED = 1100; // a second after an ActivityLogEntry message
test('dashboard-live', async check => {
    const d = await dashboardHome(['dashboard-live']);
    check('dashboard-live: the SDK Api\'s subscribe wrapped once ApiClient is set; the cards as the page fetched them', d.socket.Api.prototype.subscribe !== d.original && d.w.__webClientFixes.found.sessionMessages === true && d.cards() === 's1,s2,s3', d.cards());
    d.end('s2'); // the phone's page closed: the server ends its session
    check('dashboard-live: a session the server ended: its card taken off, the others kept', d.cards() === 's1,s3' && d.count() === 1, d.cards());
    check('dashboard-live: ...counted, saying what it did', d.details().join() === 'Devices: took off 1 card of sessions that ended or went quiet', d.details().join());
    d.server.sessions = [liveSession('s4', 'tablet', { playing: true }), liveSession('s3', 'laptop'), liveSession('s1', 'tv', { playing: true })];
    d.push();
    check('dashboard-live: a new session added after the cards there, which keep their order (by Id) whatever the server\'s', d.cards() === 's1,s3,s4' && d.count() === 1, d.cards());
    d.server.sessions = [liveSession('s3', 'laptop')]; // the TV signed out, the tablet's app closed
    d.push();
    check('dashboard-live: a sign-out and a closed app: both cards taken off', d.cards() === 's3' && d.count() === 2, d.cards());
    d.push([]);
    check('dashboard-live: an empty list clears the cards', d.cards() === '' && d.count() === 3, d.cards());
});
test('dashboard-live', async check => {
    // A session last active 200 s ago: the page's fetch (960 s) lists it, jellyfin-web's filter (95 s) not; one with
    // neither a user nor anything playing isn't kept either.
    const quiet = [liveSession('s1', 'tv', { playing: true }), liveSession('s5', 'kodi', { ago: 200, playing: true })];
    const d = await dashboardHome(['dashboard-live'], { sessions: quiet });
    check('dashboard-live: the page\'s first list left as it is until a message comes', d.cards() === 's1,s5' && d.count() === 0, d.cards());
    d.push();
    check('dashboard-live: a session gone quiet (jellyfin-web\'s filter: 95 s) taken off at the first message', d.cards() === 's1' && d.count() === 1, d.cards());
    d.push([liveSession('s1', 'tv', { playing: true }), Object.assign(liveSession('s6', 'anon'), { UserId: null })]);
    check('dashboard-live: a session with no user and nothing playing gets no card', d.cards() === 's1' && d.count() === 1, d.cards());
});
test('dashboard-live', async check => {
    // Two sessions on one device id (two users of one browser, or two apps sharing an id): jellyfin-web's merge by
    // DeviceId puts the second over the first, and the page's own copy of the second stays.
    const shared = [liveSession('a', 'shared', { user: 'u1', playing: true }), liveSession('b', 'shared', { user: 'u2' }), liveSession('c', 'tv')];
    const runs = await Promise.all([dashboardHome([], { sessions: shared }), dashboardHome(['dashboard-live'], { sessions: shared })]);
    runs.forEach(d => d.push());
    check('dashboard-live: off: two sessions sharing a device id end up as one, shown twice (the bug)', runs[0].cards() === 'b,b,c', runs[0].cards());
    check('dashboard-live: on: each has its card, in their order', runs[1].cards() === 'a,b,c' && runs[1].count() === 1 && /^Devices: showed sessions sharing a device id apart$/.test(runs[1].details()[0]), runs[1].cards() + ' ' + runs[1].details());
});
test('dashboard-live', async check => {
    const d = await dashboardHome([]);
    check('dashboard-live: off: the SDK left alone', d.socket.Api.prototype.subscribe === d.original && !d.w.__webClientFixes.found.sessionMessages);
    d.end('s2');
    check('dashboard-live: off: the ended session keeps its card (the bug the fix is for)', d.cards() === 's1,s2,s3', d.cards());
    d.newEntry();
    await wait(ACTIVITY_JUDGED);
    check('dashboard-live: off: no activity messages asked for, the Activity list stays as it was (the bug)', !d.socket.sent.includes('ActivityLogEntryStart') && d.activity() === '1', `${d.socket.sent} ${d.activity()}`);
});
test('dashboard-live', async check => {
    const runs = await Promise.all([dashboardHome('f=&c=dashboard-live'), dashboardHome('f=&c=dashboard-live', { fixed: true })]);
    const [buggy, fixed] = runs;
    runs.forEach(d => d.push());
    await wait(20);
    check('dashboard-live check: a message with nothing to take off: nothing told', runs.every(d => !checks(d.posts).length && d.count() === 0), runs.map(d => checks(d.posts)).join(' | '));
    runs.forEach(d => d.end('s2'));
    await wait(20);
    check('dashboard-live check: 12.4 keeping an ended session\'s card is the bug (and repaired)', checksOf(buggy) === 'dashboard-live:bug' && buggy.cards() === 's1,s3' && buggy.count() === 1, checksOf(buggy) + ' ' + buggy.cards());
    check('dashboard-live check: jellyfin-web taking it off itself is a clean pass, nothing done', checksOf(fixed) === 'dashboard-live:clean' && fixed.cards() === 's1,s3' && fixed.count() === 0, checksOf(fixed) + ' ' + fixed.cards());
    check('dashboard-live check: ...jellyfin-web\'s handler run again dry wrote nothing: the list written once a message', fixed.writes(SESSIONS_KEY) === 2, fixed.writes(SESSIONS_KEY));
});
test('dashboard-live', async check => {
    // Another Sessions handler given to the SDK's Api ahead of the widget's (wrapped too): it writes no Devices list,
    // so it runs once, as it is, and the list isn't looked at before jellyfin-web's own handler has run.
    const d = await dashboardHome('f=&c=dashboard-live', { fixed: true, mount: false });
    let heard = 0;
    d.socket.api.subscribe(['Sessions'], () => { heard++; });
    d.mountDevices();
    await wait(20);
    d.end('s2');
    await wait(20);
    check('dashboard-live check: a handler ahead of jellyfin-web\'s that writes no list: run once, only jellyfin-web\'s update judged (a clean pass)', heard === 1 && checksOf(d) === 'dashboard-live:clean' && d.cards() === 's1,s3', checksOf(d));
});
test('dashboard-live', async check => {
    const runs = await Promise.all([dashboardHome('f=&w=dashboard-live'), dashboardHome('f=&w=dashboard-live', { fixed: true })]);
    const [buggy, fixed] = runs;
    runs.forEach(d => d.push());
    check('dashboard-live watch: a message with nothing to take off: the list as Jellyfin left it', buggy.cards() === 's1,s2,s3' && buggy.count() === 0 && modeOf(buggy.w, 'dashboard-live') === 'watch');
    runs.forEach(d => d.end('s2'));
    await wait(20);
    check('dashboard-live watch: jellyfin-web without the bug: nothing told, the fix stays off', !fixed.posts.length && modeOf(fixed.w, 'dashboard-live') === 'watch' && fixed.cards() === 's1,s3' && fixed.count() === 0);
    check('dashboard-live watch: 12.4: the bug reported, the fix back on, the card taken off', checksOf(buggy) === 'dashboard-live:bug' && modeOf(buggy.w, 'dashboard-live') === 'fix' && buggy.cards() === 's1,s3' && buggy.count() === 1, checksOf(buggy));
});
test('dashboard-live', async check => {
    const d = await dashboardHome(['dashboard-live']);
    check('dashboard-live: the home\'s Activity lists answered: the server\'s activity messages asked for, once', d.socket.sent.filter(m => m === 'ActivityLogEntryStart').length === 1 && d.activity() === '1' && d.alerts() === '2', d.socket.sent.join());
    d.newEntry();
    await wait(300);
    check('dashboard-live: a new entry: not fetched at once (the entries of a second go together)', d.activity() === '1' && d.ours() === 0);
    d.newEntry();
    d.newEntry(false);
    await wait(ACTIVITY_JUDGED);
    check('dashboard-live: ...a second on, the Activity and Alerts lists fetched again, once, those queries only', d.activity() === '4,3,1' && d.alerts() === '5,2' && d.fetches(d.ACTIVITY) === 2 && d.ours() === 1 && d.count() === 1, `${d.activity()} ${d.alerts()} ${d.fetches(d.ACTIVITY)} ${d.ours()}`);
    check('dashboard-live: ...counted, saying what it did', d.details().join() === 'Activity: fetched again after a new entry', d.details().join());
    refuseInvalidate(d.client);
    d.newEntry();
    await wait(ACTIVITY_JUDGED);
    const failed = d.w.__webClientFixes.failed;
    check('dashboard-live: the fix\'s invalidate failing on the next entry: not counted again, the failure listed', d.count() === 1 && failed.includes('could not hook the dashboard\'s Activity: no invalidate'), d.count() + ' ' + failed.join(' | '));
    d.leave();
    await wait(20);
    check('dashboard-live: leaving the home stops the activity messages (and the Devices widget\'s own subscription ends as it did)', d.socket.sent.join() === 'SessionsStart,ActivityLogEntryStart,SessionsStop,ActivityLogEntryStop' && !d.socket.handlers.size, d.socket.sent.join());
});
test('dashboard-live', async check => {
    const runs = await Promise.all([dashboardHome('f=&c=dashboard-live'), dashboardHome('f=&c=dashboard-live', { fixedActivity: true })]);
    const [buggy, fixed] = runs;
    runs.forEach(d => d.newEntry());
    await wait(ACTIVITY_JUDGED);
    check('dashboard-live check: 12.4 leaving the Activity list after a new entry is the bug (and it is fetched)', checksOf(buggy) === 'dashboard-live:bug' && buggy.activity() === '3,1' && buggy.ours() === 1, checksOf(buggy) + ' ' + buggy.activity());
    check('dashboard-live check: jellyfin-web fetching it itself is a clean pass, nothing done', checksOf(fixed) === 'dashboard-live:clean' && fixed.activity() === '3,1' && fixed.ours() === 0, checksOf(fixed) + ' ' + fixed.activity());
    buggy.newEntry();
    await wait(ACTIVITY_JUDGED);
    check('dashboard-live check: the fix\'s own fetch, a second before, isn\'t mistaken for Jellyfin\'s', checksOf(buggy) === 'dashboard-live:bug' && buggy.activity() === '4,3,1' && buggy.ours() === 2, checksOf(buggy));
});
test('dashboard-live', async check => {
    // Checking: the page shown again within the second after a new entry, when TanStack fetches the lists shown
    // again whatever the message (refetchOnWindowFocus, the lists stale by then: staleTime 0 here; the event
    // bubbles to window, where TanStack's focusManager hears it): nothing judged (code review). And the fix's own
    // fetch made through the client's own invalidateQueries, which the other fixes' hooks of it (home-rows' here)
    // don't hear.
    const [shown, own] = await Promise.all([dashboardHome('f=&c=dashboard-live', { queries: { staleTime: 0 } }), dashboardHome('f=home-rows&c=dashboard-live')]);
    const before = shown.fetches(shown.ACTIVITY);
    shown.newEntry();
    shown.w.document.dispatchEvent(new shown.w.Event('visibilitychange', { bubbles: true }));
    const hooked = own.client.invalidateQueries;
    let heard = 0;
    own.client.invalidateQueries = function () { heard++; return hooked.apply(this, arguments); };
    own.newEntry();
    await wait(ACTIVITY_JUDGED);
    check('dashboard-live check: the page shown again within the second: TanStack fetches the list itself, nothing judged, the fix fetches nothing', shown.fetches(shown.ACTIVITY) === before + 1 && !checks(shown.posts).length && shown.ours() === 0, `${before} ${shown.fetches(shown.ACTIVITY)} ${checksOf(shown)}`);
    check('dashboard-live check: its own fetch through the client\'s own invalidateQueries, which other fixes don\'t hear', checksOf(own) === 'dashboard-live:bug' && own.ours() === 1 && heard === 0, `${checks(own.posts)} ${own.ours()} ${heard}`);
});
test('dashboard-live', async check => {
    const runs = await Promise.all([dashboardHome('f=&w=dashboard-live'), dashboardHome('f=&w=dashboard-live', { fixedActivity: true })]);
    const [buggy, fixed] = runs;
    check('dashboard-live watch: the activity messages asked for, to hear them', runs.every(d => d.socket.sent.includes('ActivityLogEntryStart')));
    runs.forEach(d => d.newEntry());
    await wait(ACTIVITY_JUDGED);
    check('dashboard-live watch: jellyfin-web fetching the list itself: nothing told, the fix stays off', !fixed.posts.length && modeOf(fixed.w, 'dashboard-live') === 'watch' && fixed.ours() === 0 && fixed.activity() === '3,1');
    check('dashboard-live watch: 12.4: the bug reported, the fix back on, the list fetched', checksOf(buggy) === 'dashboard-live:bug' && modeOf(buggy.w, 'dashboard-live') === 'fix' && buggy.activity() === '3,1' && buggy.count() === 1, checksOf(buggy));
});
test('dashboard-live', async check => {
    // The Activity page (its own list, paged) and a user the server doesn't give the activity log to: no messages.
    // The refusal not retried, so both lists have failed by the time the script looks.
    const runs = await Promise.all([dashboardHome(['dashboard-live'], { hash: '#/dashboard/activity' }), dashboardHome(['dashboard-live'], { mount: false, queries: { retry: false } })]);
    const [page, refused] = runs;
    refused.server.refuse = true;
    refused.mountActivity();
    await wait(50);
    const failed = [refused.ACTIVITY, refused.ALERTS].map(key => refused.client.getQueryState(key).status).join();
    check('dashboard-live: the Activity page\'s list: no activity messages asked for', !page.socket.sent.includes('ActivityLogEntryStart'), page.socket.sent.join());
    check('dashboard-live: the activity log refused (not an admin): both lists failed, no activity messages asked for', failed === 'error,error' && !refused.socket.sent.length, failed + ' ' + refused.socket.sent.join());
    page.newEntry();
    await wait(ACTIVITY_JUDGED);
    check('dashboard-live: ...nor anything fetched', page.ours() === 0 && page.count() === 0);
});
test('dashboard-live', async check => {
    // Off the dashboard (a page with the same list somewhere else): left as it is.
    const d = await dashboardHome(['dashboard-live'], { hash: '#/home' });
    d.end('s2');
    check('dashboard-live: off the dashboard: nothing done', d.cards() === 's1,s2,s3' && d.count() === 0, d.cards());
});
test('dashboard-live', async check => {
    // Which sessions stay is jellyfin-web's own filter's call (its handler run dry): one keeping sessions active
    // within 300 s keeps the one quiet for 200 s, with the bug and without it.
    const quiet = () => [liveSession('s1', 'tv', { playing: true }), liveSession('s5', 'kodi', { ago: 200, playing: true })];
    const runs = await Promise.all([dashboardHome(['dashboard-live'], { sessions: quiet(), active: 300 }), dashboardHome('f=&c=dashboard-live', { sessions: quiet(), active: 300, fixed: true })]);
    const [on, fixed] = runs;
    runs.forEach(d => d.push());
    check('dashboard-live: a jellyfin-web keeping sessions longer: the quiet one kept, nothing done', on.cards() === 's1,s5' && on.count() === 0, on.cards());
    runs.forEach(d => d.end('s1'));
    check('dashboard-live: ...an ended one still taken off', on.cards() === 's5' && on.count() === 1, on.cards());
    check('dashboard-live check: ...and such a jellyfin-web without the bug is a clean pass, nothing done', checksOf(fixed) === 'dashboard-live:clean' && fixed.cards() === 's5' && fixed.count() === 0, checksOf(fixed) + ' ' + fixed.cards());
});
test('dashboard-live', async check => {
    // A handler giving setQueryData an updater (its dry run's updater given no list, as nothing is cached then).
    const runs = await Promise.all([dashboardHome(['dashboard-live'], { updater: true }), dashboardHome('f=&c=dashboard-live', { updater: true, fixed: true })]);
    const [on, fixed] = runs;
    runs.forEach(d => d.end('s2'));
    check('dashboard-live: a handler giving setQueryData an updater: the card taken off all the same', on.cards() === 's1,s3' && on.count() === 1, on.cards());
    check('dashboard-live check: ...and one without the bug is a clean pass', checksOf(fixed) === 'dashboard-live:clean' && fixed.cards() === 's1,s3' && fixed.count() === 0, checksOf(fixed) + ' ' + fixed.cards());
});
test('dashboard-live', async check => {
    // jellyfin-web making the SDK's Api just after setting ApiClient: found a moment later. The handlers given to
    // ApiClient.subscribe (the copy bound before: the remote control's, serverNotifications') aren't wrapped, and
    // jellyfin-web's own unsubscribe still removes the widget's wrapped handler.
    const d = await dashboardHome(['dashboard-live'], { sdkLater: true, mount: false });
    const remote = () => {};
    d.apiClient.subscribe(['Sessions'], remote);
    d.mountDevices();
    await wait(20);
    const handlers = d.socket.handlers.get('Sessions');
    check('dashboard-live: the SDK\'s Api made after ApiClient: found a moment later', d.socket.Api.prototype.subscribe !== d.original && handlers.length === 2 && handlers[0] === remote && handlers[1] !== remote);
    d.end('s2');
    check('dashboard-live: ...and the card taken off', d.cards() === 's1,s3' && d.count() === 1, d.cards());
    d.leave();
    check('dashboard-live: the widget leaving removes its wrapped handler, the remote control\'s stays', d.socket.handlers.get('Sessions').length === 1 && d.socket.handlers.get('Sessions')[0] === remote);
});
test('dashboard-live', async check => {
    // The fix failing as it looks at the list a Sessions message wrote (here a session's Id unreadable the first time,
    // the fix's read): the list as jellyfin-web left it, nothing thrown, the failure listed.
    const d = await dashboardHome(['dashboard-live']);
    const odd = liveSession('x', 'odd', { playing: true });
    let reads = 0;
    Object.defineProperty(odd, 'Id', { get: () => { if (!reads++) { throw new Error('no id'); } return 's9'; }, enumerable: true });
    const threw = throws(() => d.socket.deliver({ MessageType: 'Sessions', Data: [odd] }));
    const failed = d.w.__webClientFixes.failed;
    check('dashboard-live: the fix failing on a Sessions message: the list as jellyfin-web left it, nothing thrown, the failure listed', !threw && d.cards() === 's1,s2,s3,s9' && d.count() === 0 && failed.includes('could not hook a Sessions message: no id'), threw + ' ' + d.cards() + ' ' + failed.join(' | '));
});

test('dashboard-live', async check => {
    // jellyfin-web's handler failing only as the fix runs it again dry (here the message's data unreadable the second
    // time): a step the fix takes, so listed; the list as jellyfin-web left it, nothing thrown.
    const d = await dashboardHome(['dashboard-live']);
    let reads = 0;
    const sessions = [liveSession('s1', 'one'), liveSession('s2', 'two'), liveSession('s3', 'three'), liveSession('x', 'nine', { playing: true })];
    const msg = { MessageType: 'Sessions', get Data() { if (reads++ === 1) { throw new Error('not twice'); } return sessions; } };
    const threw = throws(() => d.socket.deliver(msg));
    const failed = d.w.__webClientFixes.failed;
    check('dashboard-live: jellyfin-web\'s handler failing as the fix runs it again: nothing thrown, nothing counted, the failure listed', !threw && d.count() === 0 && failed.includes('could not hook a Sessions message: not twice'), threw + ' ' + d.cards() + ' ' + reads + ' ' + failed.join(' | '));
});
