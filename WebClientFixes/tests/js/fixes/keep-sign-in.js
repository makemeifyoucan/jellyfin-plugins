// ================================================================ keep-sign-in (jellyfin-web #8905)
'use strict';
const { appliedCount, appliedDetails, jellyfinEvents, noteTimers, runAll, setup, test, viewEvent, wait } = require('../shared');

// jellyfin-web's check of the saved sign-in as it starts (connectionManager.js validateAuthentication, through
// utils/fetch.js ajax): a GET of <server>/System/Info with the SDK's Authorization header; ajax rejects for a status
// of 400 or more and for a body that isn't JSON, and the check's error handler clears the saved token, whatever the
// failure. Then the connection manager announces 'connected'.
const SIGNED_IN = 'MediaBrowser Client="Jellyfin%20Web", Device="Firefox", DeviceId="d1", Version="12.4.0", Token="tok"';
// A page whose fetch answers from answers, one a try (the last one repeating): { status, headers, body }, 'error' for
// a network failure, or a function giving the promise (one answered later). waits: the fix's waits asked for (the
// page's timers of 1 to 30 s); advance() lets the clock run until each has run or been cleared, those they set
// included. fetch is set before the script, as browsers have it, or after (late: jellyfin-web's polyfill on old TVs).
async function signInPage(fixes, answers, opts = {}) {
    const tries = [], timers = [];
    const fakeFetch = win => (url, init = {}) => {
        tries.push({ url: String(url), init });
        const a = answers.length > 1 ? answers.shift() : answers[0];
        if (typeof a === 'function') { return a(); }
        if (a === 'error') { return Promise.reject(new win.TypeError('NetworkError when attempting to fetch resource.')); }
        const headers = a.headers || {};
        return Promise.resolve({ status: a.status, ok: a.status >= 200 && a.status < 300, headers: { get: n => headers[n.toLowerCase()] || null },
            json: () => Promise.resolve().then(() => JSON.parse(a.body === undefined ? '{"Id":"s1"}' : a.body)) });
    };
    const s = await setup(fixes, {
        before: win => {
            noteTimers(win, timers, ms => ms >= 1000 && ms <= 30000);
            if (!opts.late) { win.fetch = fakeFetch(win); }
        }
    });
    if (opts.late) { s.w.fetch = fakeFetch(s.w); }
    s.w.Events = jellyfinEvents(); // as jellyfin-web starts
    const manager = { connectToServer() {} };
    const server = { Id: 's1', UserId: 'u1', AccessToken: 'tok' };
    const page = {
        w: s.w, tries, server, manager,
        get waits() { return timers.map(t => t.ms); },
        advance: () => runAll(timers),
        count: () => appliedCount(s.w, 'keep-sign-in'),
        // validateAuthentication as 12.4 has it; outcome() is its result once settled ('kept', 'erased'), null till then
        check(url = 'http://srv/System/Info', init) {
            let outcome = null;
            s.w.fetch(url, init || { headers: { Authorization: SIGNED_IN, accept: 'application/json' }, method: 'GET', credentials: 'same-origin' })
                .then(r => (r.status < 400 ? r.json() : Promise.reject(r)))
                .then(() => { outcome = 'kept'; }, () => { server.UserId = null; server.AccessToken = null; outcome = 'erased'; });
            return () => outcome;
        },
        connected: () => s.w.Events.trigger(manager, 'connected', [{ State: 3 }])
    };
    return page;
}

test('keep-sign-in', async check => {
    const p = await signInPage(['keep-sign-in'], [{ status: 503 }, { status: 503 }, { status: 200 }]);
    const outcome = p.check();
    await wait(5);
    check('keep-sign-in: a 503 to the check at start-up is held: jellyfin-web hasn\'t heard, the token is still there', p.tries.length === 1 && outcome() === null && p.server.AccessToken === 'tok', `${p.tries.length} ${outcome()}`);
    await p.advance();
    check('keep-sign-in: ...asked again after 1 s and 2 s; the 200 goes to jellyfin-web, which keeps the sign-in', p.tries.length === 3 && outcome() === 'kept' && p.server.AccessToken === 'tok' && p.waits.join() === '1000,2000', `${p.tries.length} ${outcome()} ${p.waits}`);
    check('keep-sign-in: ...the same request each time', p.tries.every(t => t.url === 'http://srv/System/Info' && t.init === p.tries[0].init));
    check('keep-sign-in: ...counted once, saying what failed', p.count() === 1 && /failed \(503\), and the server answered try 3/.test(appliedDetails(p.w, 'keep-sign-in')[0]), appliedDetails(p.w, 'keep-sign-in').join());
    let heard = 0;
    p.w.Events.on(p.manager, 'connected', () => heard++);
    p.connected();
    check('keep-sign-in: ...and the connection manager\'s connected still goes to jellyfin-web\'s listeners', heard === 1);
});
test('keep-sign-in', async check => {
    // Switched off, with another fix wrapping fetch: jellyfin-web hears the 503 at once and forgets the sign-in.
    const p = await signInPage(['parental-refusal'], [{ status: 503 }, { status: 200 }]);
    const outcome = p.check();
    await wait(30);
    check('keep-sign-in off: the 503 reaches jellyfin-web, which forgets the sign-in, as 12.4 does', p.tries.length === 1 && outcome() === 'erased' && p.server.AccessToken === null && p.count() === 0, `${p.tries.length} ${outcome()}`);
});
test('keep-sign-in', async check => {
    // Network failures (the connection dropping, a proxy closing it), and a healthy server.
    const [p, healthy] = await Promise.all([signInPage(['keep-sign-in'], ['error', 'error', { status: 200 }]), signInPage(['keep-sign-in'], [{ status: 200 }])]);
    const outcome = p.check(), fine = healthy.check();
    await wait(5);
    await Promise.all([p.advance(), healthy.advance()]);
    check('keep-sign-in: network failures are asked again too, and the sign-in kept', p.tries.length === 3 && outcome() === 'kept' && p.waits.join() === '1000,2000' && p.count() === 1 &&
        /NetworkError/.test(appliedDetails(p.w, 'keep-sign-in')[0]), `${p.tries.length} ${outcome()} ${p.waits}`);
    check('keep-sign-in: a server that answers: once, at once, nothing counted', healthy.tries.length === 1 && fine() === 'kept' && !healthy.waits.length && healthy.count() === 0);
});
test('keep-sign-in', async check => {
    // The server's own answers go to jellyfin-web as they come: a refused token, any other 4xx, a 200 that isn't JSON.
    const answers = [{ status: 401 }, { status: 403 }, { status: 404 }, { status: 200, body: '<!doctype html><title>Sign in</title>' }];
    const pages = await Promise.all(answers.map(a => signInPage(['keep-sign-in'], [a, { status: 200 }])));
    const outcomes = pages.map(p => p.check());
    await wait(30);
    check('keep-sign-in: 401, 403, another 4xx and a 200 that isn\'t JSON reach jellyfin-web at once, as they came (it forgets the sign-in, as 12.4 does)',
        pages.every((p, i) => p.tries.length === 1 && outcomes[i]() === 'erased' && !p.waits.length && p.count() === 0), pages.map((p, i) => p.tries.length + ':' + outcomes[i]()).join());
});
test('keep-sign-in', async check => {
    // Retry-After: Jellyfin's start-up server sends "005"; a date; one shorter than the fix's own wait; one past 90 s.
    const soon = new Date(Date.now() + 10000).toUTCString();
    const [secs, date, short, past] = await Promise.all([
        signInPage(['keep-sign-in'], [{ status: 503, headers: { 'retry-after': '005' } }, { status: 200 }]),
        signInPage(['keep-sign-in'], [{ status: 503, headers: { 'retry-after': soon } }, { status: 200 }]),
        signInPage(['keep-sign-in'], [{ status: 429, headers: { 'retry-after': '0' } }, { status: 200 }]),
        signInPage(['keep-sign-in'], [{ status: 503, headers: { 'retry-after': '120' } }, { status: 200 }])]);
    const outcomes = [secs, date, short, past].map(p => p.check());
    await wait(5);
    await Promise.all([secs, date, short, past].map(p => p.advance()));
    check('keep-sign-in: Retry-After in seconds is waited for', secs.waits.join() === '5000' && outcomes[0]() === 'kept', secs.waits.join());
    check('keep-sign-in: ...and as a date', date.waits.length === 1 && date.waits[0] > 8000 && date.waits[0] <= 10000 && outcomes[1]() === 'kept', date.waits.join());
    check('keep-sign-in: ...one shorter than the fix\'s own wait (a 429) still waits 1 s', short.waits.join() === '1000' && outcomes[2]() === 'kept', short.waits.join());
    check('keep-sign-in: ...one past 90 s: the answer goes to jellyfin-web at once', past.tries.length === 1 && !past.waits.length && outcomes[3]() === 'erased', `${past.tries.length} ${outcomes[3]()}`);
});
test('keep-sign-in', async check => {
    // A server that never answers: asked again for up to 90 s, then jellyfin-web gets the last answer, as 12.4 does.
    const p = await signInPage(['keep-sign-in'], [{ status: 502 }]);
    const outcome = p.check();
    await wait(5);
    await p.advance();
    check('keep-sign-in: ...until the next try would come after 90 s: the last 502 goes to jellyfin-web, which forgets the sign-in', outcome() === 'erased' && p.tries.length === 9 &&
        p.waits.join() === '1000,2000,4000,8000,16000,16000,16000,16000' && p.count() === 0, `${outcome()} ${p.tries.length} ${p.waits}`);
    await wait(20);
    check('keep-sign-in: ...and isn\'t asked again', p.tries.length === 9);
});
test('keep-sign-in', async check => {
    // A page of jellyfin-web's left sends a pagehide of its own (viewManager.js v12.4 dispatchViewEvent): asked again all the same.
    const view = await signInPage(['keep-sign-in'], [{ status: 503 }, { status: 200 }]), viewOutcome = view.check();
    await wait(5);
    viewEvent(view.w.document.body, 'pagehide');
    await view.advance(); await wait(20);
    check('keep-sign-in: a page of jellyfin-web\'s left meanwhile: asked again, the sign-in kept', view.tries.length === 2 && viewOutcome() === 'kept', `${view.tries.length} ${viewOutcome()}`);
    // The page going (a reload): a failure held or arriving after pagehide never reaches jellyfin-web.
    let abort;
    const [held, inFlight] = await Promise.all([signInPage(['keep-sign-in'], [{ status: 503 }, { status: 200 }]),
        signInPage(['keep-sign-in'], [() => new Promise((resolve, reject) => { abort = reject; })])]);
    const heldOutcome = held.check(), inFlightOutcome = inFlight.check();
    await wait(5);
    [held, inFlight].forEach(p => p.w.dispatchEvent(new p.w.PageTransitionEvent('pagehide', { persisted: false })));
    abort(new inFlight.w.TypeError('NetworkError when attempting to fetch resource.')); // Firefox, as a reload aborts it
    await wait(5);
    await Promise.all([held.advance(), inFlight.advance()]);
    check('keep-sign-in: after pagehide, a held 503 isn\'t asked again nor answered: the sign-in stays saved', held.tries.length === 1 && heldOutcome() === null && held.server.AccessToken === 'tok', `${held.tries.length} ${heldOutcome()}`);
    check('keep-sign-in: ...nor a request aborted as the page goes', inFlight.tries.length === 1 && inFlightOutcome() === null && inFlight.server.AccessToken === 'tok' && !inFlight.waits.length, `${inFlight.tries.length} ${inFlightOutcome()}`);
    // Back from the back-forward cache, it asks again at once.
    held.w.dispatchEvent(new held.w.PageTransitionEvent('pageshow', { persisted: true }));
    await wait(20);
    check('keep-sign-in: ...back from the back-forward cache (pageshow, persisted), asked again at once and answered', held.tries.length === 2 && heldOutcome() === 'kept', `${held.tries.length} ${heldOutcome()}`);
});
test('keep-sign-in', async check => {
    // Only that check: once jellyfin-web is connected, other /System/Info requests (the dashboard's,
    // apiClient.getSystemInfo) are its own; before it, requests without a saved token, other paths, other methods.
    const p = await signInPage(['keep-sign-in'], [{ status: 503 }]);
    const init = auth => ({ headers: { Authorization: auth, accept: 'application/json' }, method: 'GET', credentials: 'same-origin' });
    const others = [p.check('http://srv/System/Info', init(SIGNED_IN.replace('Token="tok"', 'Token=""'))), p.check('http://srv/System/Info/Public'),
        p.check('http://srv/System/Info', Object.assign(init(SIGNED_IN), { method: 'POST' })), p.check('http://srv/System/Info/Storage', init(SIGNED_IN)),
        p.check(new p.w.URL('http://srv/System/Info'), init(SIGNED_IN))];
    await wait(20);
    check('keep-sign-in: before connected, a check without a token, /System/Info/Public, a POST, another path and a URL object go as they are', others.every(o => o() === 'erased') && p.tries.length === 5 && !p.waits.length, others.map(o => o()).join());
    p.w.close();
    const q = await signInPage(['keep-sign-in'], [{ status: 503 }]);
    q.w.Events.trigger({}, 'connected', []); // another object's
    const stillHeld = q.check();
    await wait(5);
    check('keep-sign-in: a connected from another object doesn\'t end it', stillHeld() === null && q.tries.length === 1);
    q.connected();
    const after = q.check('http://srv:8096/System/Info');
    await wait(5);
    check('keep-sign-in: once the connection manager announced connected, /System/Info with the token goes as it is', after() === 'erased' && q.tries.filter(t => t.url === 'http://srv:8096/System/Info').length === 1, after());
});
test('keep-sign-in', async check => {
    // jellyfin-web's fetch polyfill (old TVs' Chrome), set after the script: wrapped as it is set, and held all the same.
    const p = await signInPage(['keep-sign-in'], ['error', { status: 200 }], { late: true });
    const outcome = p.check();
    await wait(5);
    await p.advance();
    check('keep-sign-in: fetch set after the script (the polyfill): the failure held, asked again, the sign-in kept', p.tries.length === 2 && outcome() === 'kept' && p.count() === 1, `${p.tries.length} ${outcome()}`);
});
