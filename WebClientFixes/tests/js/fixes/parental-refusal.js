// ================================================================ parental-refusal (jellyfin #17740, jellyfin-web #4447)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, fakeRequests, jellyfinEvents, modeOf, setup, test, until, wait
} = require('../shared');

// A user whose access schedule has ended, on a library page: the server refuses every request with 403, marked
// X-Application-Error-Code: ParentalControl by the fix's server part (opts.code: another code, or none). jellyfin-web
// 12.4: appRouter.onRequestFail on the API client's requestfail, which jellyfin-apiclient raises for its own
// requests (fetch) through its own copy of Events; the SDK's requests (XMLHttpRequest) raise nothing, unless
// opts.sdkAnswers (a jellyfin-web that answers them itself, as axios settles). The router's message timer is handed
// its method unbound, so the browser calls it on window, unless opts.boundMessage.
const ACCESS_RESTRICTED = 'Access is currently restricted. Please try again later.';
const SIGN_IN_PAGES = ['/addserver', '/selectserver', '/login', '/forgotpassword', '/forgotpasswordpin', '/wizardremoteaccess', '/wizardfinish', '/wizardlibrary', '/wizardsettings', '/wizardstart', '/wizarduser'];
const refusedKid = async (fixes, opts = {}) => {
    const k = { told: 0, shown: [], alerts: [] };
    const coded = { 'x-application-error-code': opts.code === undefined ? 'ParentalControl' : opts.code };
    let stubs = null;
    const s = await setup(fixes, {
        hash: opts.hash || '#/movies',
        before: win => {
            stubs = fakeRequests(win, (method, url) => {
                if (/\/WebClientFixes\//.test(url) || opts.allowed) { return { ok: true, status: 204 }; }
                return { ok: false, status: 403, headers: opts.code === null ? {} : coded };
            });
            Object.assign(win.ApiClient, { serverAddress: () => opts.server || 'http://srv', serverId: () => 'srv1' });
        }
    });
    const w = s.w;
    w.Events = jellyfinEvents(); // set by jellyfin-web's init, after this script
    const apiclientEvents = jellyfinEvents(); // jellyfin-apiclient's own copy: the same _callbacks
    const router = {
        forcedLogoutMsg: null, msgTimeout: null,
        onForcedLogoutMessageTimeout() { const msg = this.forcedLogoutMsg; this.forcedLogoutMsg = null; if (msg) { k.alerts.push(msg); } },
        showForcedLogoutMessage(msg) {
            this.forcedLogoutMsg = msg;
            if (this.msgTimeout) { w.clearTimeout(this.msgTimeout); }
            this.msgTimeout = w.setTimeout(() => router.onForcedLogoutMessageTimeout.call(opts.boundMessage ? router : w), 100);
        },
        showLocalLogin(serverId) { k.shown.push(serverId); w.setTimeout(() => { w.location.hash = '#/login?serverid=' + serverId; }, 0); },
        onRequestFail(_e, data) {
            if (data.status === 403 && data.errorCode === 'ParentalControl') {
                k.told++;
                if (!SIGN_IN_PAGES.includes(w.location.hash.replace(/^#!?/, '').split('?')[0])) {
                    router.showForcedLogoutMessage(ACCESS_RESTRICTED);
                    router.showLocalLogin(this.serverId());
                }
            }
        }
    };
    w.Emby = { Page: router };
    w.Events.on(w.ApiClient, 'requestfail', router.onRequestFail);
    // jellyfin-apiclient's fetchWithFailover: a refused answer raises requestfail as the promise settles.
    k.apiRequest = path => w.fetch('http://srv' + path, { method: 'POST' }).then(r => {
        if (r.status >= 400) {
            apiclientEvents.trigger(w.ApiClient, 'requestfail', [{ url: 'http://srv' + path, status: r.status, errorCode: r.headers.get('X-Application-Error-Code') }]);
        }
    });
    k.sdkRequest = url => {
        const x = new w.XMLHttpRequest();
        x.open('GET', /^http/.test(url) ? url : 'http://srv' + url);
        if (opts.sdkAnswers) {
            x.addEventListener('loadend', () => {
                if (x.status === 403) { w.Events.trigger(w.ApiClient, 'requestfail', [{ url, status: 403, errorCode: x.getResponseHeader('X-Application-Error-Code') }]); }
            });
        }
        x.send();
    };
    k.route = () => w.location.hash.replace(/^#!?/, '').split('?')[0];
    k.count = () => appliedCount(w, 'parental-refusal');
    k.details = () => appliedDetails(w, 'parental-refusal');
    return Object.assign(k, s, stubs);
};
test('parental-refusal', async check => {
    const k = await refusedKid(['parental-refusal']);
    k.sdkRequest('/Items?ParentId=films&Recursive=true');
    await wait(20);
    await until(() => k.told === 1 && k.route() === '/login');
    check('0.17 parental-refusal: an SDK request refused by the schedule (ParentalControl): told to jellyfin-web, which signs out to the sign-in page', k.told === 1 && k.shown.join() === 'srv1' && k.route() === '/login', `${k.told} ${k.shown} ${k.route()}`);
    check('0.17 parental-refusal: ...the router\'s message function wrapped on the router before it was told', k.w.Emby.Page.__wcfMessage === true);
    await wait(300);
    await until(() => k.alerts.length > 0);
    check('0.17 parental-refusal: ...then jellyfin-web\'s message, through its own function, as its timer fires', k.alerts.join() === ACCESS_RESTRICTED && k.w.Emby.Page.forcedLogoutMsg === null, k.alerts.join());
    check('0.17 parental-refusal: counted twice, saying what', k.count() === 2 && k.details()[0] === 'signed out: the access schedule refused GET /Items' && /message, which it never showed$/.test(k.details()[1]), JSON.stringify(k.details()));
});
test('parental-refusal', async check => {
    // The server's address typed in with its port (connectionManager keeps an address with a protocol as it is), and
    // the SDK's request to it (axios: baseURL and the path, as strings).
    const k = await refusedKid(['parental-refusal'], { server: 'http://SRV:80' });
    k.sdkRequest('http://SRV:80/Items?ParentId=films');
    await wait(20);
    await until(() => k.told === 1 && k.route() === '/login');
    check('0.17 parental-refusal: the server\'s address with its default port: still this server\'s refusal, told', k.told === 1 && k.route() === '/login', `${k.told} ${k.route()}`);
});
test('parental-refusal', async check => {
    // Switched off: jellyfin-web 12.4 as it is. The SDK's refusal says nothing; the API client's signs out, without the message.
    const k = await refusedKid([]);
    check('0.17 parental-refusal: off: fetch and XMLHttpRequest left alone', k.w.fetch === k.fetchStub && k.w.XMLHttpRequest.prototype.open === k.openStub);
    k.sdkRequest('/Items');
    await wait(400);
    check('0.17 parental-refusal: off: an SDK refusal leaves the page as it is (the bug)', k.told === 0 && k.route() === '/movies');
    await k.apiRequest('/Sessions/Capabilities/Full');
    await wait(400);
    check('0.17 parental-refusal: off: the API client\'s own refusal signs out, with no message (the bug)', k.told === 1 && k.route() === '/login' && k.alerts.length === 0);
});
test('parental-refusal', async check => {
    // The API client's own refusal: jellyfin-web told already, so not told again; its message is shown.
    const k = await refusedKid(['parental-refusal']);
    await k.apiRequest('/Sessions/Capabilities/Full');
    await wait(400);
    check('0.17 parental-refusal: the API client\'s own refusal: jellyfin-web signs out by itself, told once', k.told === 1 && k.shown.length === 1 && k.route() === '/login', `${k.told} ${k.shown}`);
    check('0.17 parental-refusal: ...and its message shown, counted once', k.alerts.join() === ACCESS_RESTRICTED && k.count() === 1, `${k.alerts} ${k.count()}`);
});
test('parental-refusal', async check => {
    // A page's requests refused together: one sign-out, one message.
    const runs = await Promise.all([refusedKid(['parental-refusal']), refusedKid(['parental-refusal'])]);
    const [sdkOnly, mixed] = runs;
    ['/UserViews', '/Items', '/Users/Me'].forEach(p => sdkOnly.sdkRequest(p));
    ['/UserViews', '/Items'].forEach(p => mixed.sdkRequest(p));
    await mixed.apiRequest('/Sessions/Capabilities/Full');
    await wait(400);
    check('0.17 parental-refusal: three SDK refusals at once: told once, signed out once, one message', sdkOnly.told === 1 && sdkOnly.shown.length === 1 && sdkOnly.alerts.length === 1 && sdkOnly.count() === 2, `${sdkOnly.told} ${sdkOnly.shown.length} ${sdkOnly.alerts.length} ${sdkOnly.count()}`);
    check('0.17 parental-refusal: SDK refusals with the API client\'s own: jellyfin-web\'s telling is the one', mixed.told === 1 && mixed.shown.length === 1 && mixed.alerts.length === 1 && mixed.count() === 1, `${mixed.told} ${mixed.shown.length} ${mixed.alerts.length} ${mixed.count()}`);
});
test('parental-refusal', async check => {
    // Nothing to do: another refusal (no code, another code), another server, an accepted request, the sign-in page.
    const runs = await Promise.all([refusedKid(['parental-refusal'], { code: null }), refusedKid(['parental-refusal'], { code: 'Other' }), refusedKid(['parental-refusal']),
        refusedKid(['parental-refusal'], { allowed: true }), refusedKid(['parental-refusal'], { hash: '#/login?serverid=srv1' })]);
    const [plain, other, elsewhere, allowed, signIn] = runs;
    [plain, other, allowed, signIn].forEach(k => k.sdkRequest('/Items'));
    elsewhere.sdkRequest('http://other/Items');
    await wait(400);
    const left = k => k.told === 0 && k.count() === 0 && k.alerts.length === 0;
    check('0.17 parental-refusal: a 403 without ParentalControl, or with another code: left alone', left(plain) && left(other) && plain.route() === '/movies');
    check('0.17 parental-refusal: another server\'s refusal: left alone', left(elsewhere) && elsewhere.route() === '/movies');
    check('0.17 parental-refusal: an accepted request: left alone', left(allowed));
    check('0.17 parental-refusal: on the sign-in page: not told (jellyfin-web ignores it there)', left(signIn) && signIn.route() === '/login');
});
test('parental-refusal', async check => {
    // Back on a page after the sign-out (Back, a bookmark): signed out again, once the page's burst is past.
    const k = await refusedKid(['parental-refusal']);
    k.sdkRequest('/Items');
    await wait(400);
    k.w.location.hash = '#/home';
    k.sdkRequest('/Users/Me');
    await wait(20);
    check('0.17 parental-refusal: back on a page at once: the same burst, not told again', k.told === 1 && k.route() === '/home');
    await wait(2000);
    k.sdkRequest('/UserViews');
    await wait(400);
    check('0.17 parental-refusal: ...2 s on: signed out again, with the message', k.told === 2 && k.shown.length === 2 && k.route() === '/login' && k.alerts.length === 2, `${k.told} ${k.shown.length} ${k.route()} ${k.alerts.length}`);
});
test('parental-refusal', async check => {
    // A jellyfin-web that answers SDK refusals and shows its message itself: nothing done.
    const k = await refusedKid(['parental-refusal'], { sdkAnswers: true, boundMessage: true });
    k.sdkRequest('/Items');
    await wait(400);
    check('0.17 parental-refusal: a jellyfin-web that answers SDK refusals and shows its message: told once (by itself), nothing done', k.told === 1 && k.shown.length === 1 && k.alerts.join() === ACCESS_RESTRICTED && k.count() === 0, `${k.told} ${k.alerts} ${k.count()}`);
});
test('parental-refusal', async check => {
    // Checking: 12.4 (the bug, repaired after jellyfin-web's second), a jellyfin-web that answers both, and one that
    // answers SDK refusals but still never shows its message.
    const runs = await Promise.all([refusedKid('f=&c=parental-refusal'), refusedKid('f=&c=parental-refusal', { sdkAnswers: true, boundMessage: true }),
        refusedKid('f=&c=parental-refusal', { sdkAnswers: true })]);
    const [buggy, fixed, messageOnly] = runs;
    runs.forEach(k => k.sdkRequest('/Items'));
    await wait(500);
    check('0.17 parental-refusal check: jellyfin-web gets a second to answer an SDK refusal itself', buggy.told === 0 && buggy.route() === '/movies' && !checks(buggy.posts).length);
    await wait(1000);
    check('0.17 parental-refusal check: 12.4: the bug (reported once), and repaired: signed out, with the message', checksOf(buggy) === 'parental-refusal:bug' && buggy.told === 1 && buggy.route() === '/login' && buggy.alerts.length === 1 && buggy.count() === 2, `${checks(buggy.posts)} ${buggy.told} ${buggy.alerts.length}`);
    check('0.17 parental-refusal check: a jellyfin-web that answers both: nothing told, nothing done (clean passes come from the server)', !checks(fixed.posts).length && fixed.told === 1 && fixed.alerts.length === 1 && fixed.count() === 0, checksOf(fixed));
    check('0.17 parental-refusal check: one that still never shows its message: the bug, and the message shown', checksOf(messageOnly) === 'parental-refusal:bug' && messageOnly.told === 1 && messageOnly.alerts.length === 1 && messageOnly.count() === 1, `${checks(messageOnly.posts)} ${messageOnly.count()}`);
});
test('parental-refusal', async check => {
    const runs = await Promise.all([refusedKid('f=&w=parental-refusal'), refusedKid('f=&w=parental-refusal', { sdkAnswers: true, boundMessage: true })]);
    const [buggy, fixed] = runs;
    runs.forEach(k => k.sdkRequest('/Items'));
    await wait(1500);
    check('0.17 parental-refusal watch: a jellyfin-web without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'parental-refusal') === 'watch' && fixed.count() === 0 && fixed.told === 1 && fixed.alerts.length === 1);
    check('0.17 parental-refusal watch: 12.4: the bug reported, the fix back on, signed out with the message', checksOf(buggy) === 'parental-refusal:bug' && modeOf(buggy.w, 'parental-refusal') === 'fix' && buggy.told === 1 && buggy.route() === '/login' && buggy.alerts.length === 1, checksOf(buggy));
});
