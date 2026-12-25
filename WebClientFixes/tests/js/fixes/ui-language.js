// ================================================================ ui-language (jellyfin #18516, jellyfin-web #8708)
'use strict';
const { appliedCount, checksOf, jellyfinEvents, logDetail, modeOf, setup, test, wait } = require('../shared');

// A browser in English (navigator.languages en-US, en) whose Jellyfin display language is another (opts.lang, put on
// <html lang> as globalize does; null: not set yet). The server socket is @jellyfin/sdk 1.0.2's WebSocketService
// (jellyfin-web 12.x), cut down to its socket's life and run in the page, so `WebSocket` there is the page's, as in a
// browser: initSocket opens ws(s)://<server>/socket?ApiKey=<token>, and updateUrl (what Api.update runs when
// jellyfin-web's LANGUAGE_CHANGE updates the SDK) closes it and opens it again. The API client's requests go through
// fetch with its own headers (Authorization: MediaBrowser ...). opts.server: the API client's serverAddress();
// opts.status(url): the status the server answers a request with (200; a 403 says ParentalControl).
const MB_AUTH = 'MediaBrowser Client="Jellyfin Web", Device="Firefox", DeviceId="d1", Version="12.4.0", Token="token"';
const MB_TOKEN = 'MediaBrowser Token="token"'; // a plugin script's own fetch: the token alone
async function uiPage(fixes, opts = {}) {
    const sockets = [], requests = [];
    let SocketStub = null, fetchStub = null;
    const s = await setup(fixes, {
        before: win => {
            Object.defineProperty(win.navigator, 'languages', { get: () => opts.browser || ['en-US', 'en'], configurable: true });
            Object.defineProperty(win.navigator, 'language', { get: () => (opts.browser || ['en-US'])[0], configurable: true });
            SocketStub = class WebSocket {
                constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; sockets.push(this); }
                close() { this.readyState = 3; }
            };
            Object.assign(SocketStub, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
            win.WebSocket = SocketStub;
            fetchStub = win.fetch = (input, init) => {
                requests.push({ input, init });
                const status = opts.status ? opts.status(String(input)) : 200; // 403: refused by the access schedule
                return Promise.resolve({ ok: status < 300, status, headers: { get: n => (status === 403 && /^x-application-error-code$/i.test(n) ? 'ParentalControl' : null) } });
            };
            if (opts.server) { win.ApiClient.serverAddress = () => opts.server; }
            if (opts.lang !== null) { win.document.documentElement.setAttribute('lang', opts.lang || 'fr'); }
        }
    });
    s.w.eval(`window.__sdkSocket = function (uri) {
        var svc = { url: new URL(uri.replace(/^http/, 'ws')) };
        svc.initSocket = function () {
            svc.socket = new WebSocket(svc.url.toString());
            svc.sawConstants = svc.socket.readyState === WebSocket.CONNECTING && WebSocket.OPEN === 1 && WebSocket.CLOSED === 3;
            svc.isSocket = svc.socket instanceof WebSocket;
        };
        svc.updateUrl = function (u) {
            if (svc.socket) { svc.socket.close(); }
            svc.url = new URL(u.replace(/^http/, 'ws'));
            svc.initSocket();
        };
        return svc;
    };`);
    const server = opts.server || 'http://srv';
    // The SDK's socket, opened (as a subscribe does once a token is set).
    const sdkSocket = () => { const svc = s.w.__sdkSocket(server + '/socket?ApiKey=token'); svc.initSocket(); return svc; };
    // The API client's fetch: a plain object of headers, Authorization first (setRequestHeaders), then accept.
    const apiFetch = (path, extra) => {
        const headers = Object.assign({ Authorization: MB_AUTH, accept: 'application/json' }, extra || {});
        return s.w.fetch(server + path, { headers, method: 'GET', credentials: 'same-origin' }).then(() => headers);
    };
    const sentLanguage = r => (r.init && r.init.headers ? (typeof r.init.headers.get === 'function' ? r.init.headers.get('accept-language')
        : (Array.isArray(r.init.headers) ? r.init.headers : Object.entries(r.init.headers)).filter(p => p[0].toLowerCase() === 'accept-language').map(p => p[1])[0]) : undefined) || null;
    const setLang = lang => s.doc.documentElement.setAttribute('lang', lang);
    return Object.assign(s, { sockets, requests, SocketStub, fetchStub, sdkSocket, apiFetch, sentLanguage, setLang, count: () => appliedCount(s.w, 'ui-language') });
}
test('ui-language', async check => {
    const p = await uiPage(['ui-language']);
    const h = new p.w.Headers({ Authorization: MB_AUTH }), pairs = [['Authorization', MB_AUTH]];
    await p.w.fetch('http://srv/Items/i1', { headers: h });
    await p.w.fetch('http://srv/Items/i2', { headers: pairs });
    check('0.17 ui-language: the caller\'s Headers object and pairs left as they were, copies sent in the display language', !h.has('accept-language') && pairs.length === 1 && p.sentLanguage(p.requests[0]) === 'fr' && p.sentLanguage(p.requests[1]) === 'fr');
});
test('ui-language', async check => {
    const p = await uiPage(['ui-language']);
    const svc = p.sdkSocket();
    check('0.17 ui-language: the SDK\'s socket opens in the display language', p.sockets.length === 1 && p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr', p.sockets.map(x => x.url).join());
    check('0.17 ui-language: ...still the page\'s WebSocket: instanceof, its constants and prototype', svc.isSocket && svc.sawConstants && p.w.WebSocket !== p.SocketStub &&
        p.w.WebSocket.prototype === p.SocketStub.prototype && p.w.WebSocket.OPEN === 1 && p.sockets[0] instanceof p.w.WebSocket && p.w.WebSocket.name === 'WebSocket');
    const own = await p.apiFetch('/Users/u1/Items/i1');
    await p.apiFetch('/Items/i1/PlaybackInfo');
    check('0.17 ui-language: the API client\'s requests carry the display language, as the SDK\'s do', p.requests.length === 2 && p.requests.every(r => p.sentLanguage(r) === 'fr'), p.requests.map(p.sentLanguage).join());
    check('0.17 ui-language: ...in a copy: the API client\'s headers left as they were, the rest sent as given', !('Accept-Language' in own) && p.requests[0].init.headers !== own &&
        p.requests[0].init.headers.Authorization === MB_AUTH && p.requests[0].init.headers.accept === 'application/json' && p.requests[0].init.method === 'GET' && p.requests[0].init.credentials === 'same-origin');
    check('0.17 ui-language: counted for the socket, and once for the page\'s requests', p.count() === 2 && /server socket in the display language \(fr\)/.test(logDetail(p.w, 0)) &&
        /requests in the display language \(fr\)/.test(logDetail(p.w, 1)), JSON.stringify(p.w.__webClientFixes.log));
});
test('ui-language', async check => {
    // The server's address typed in with its default port: the SDK's socket address has it without (new URL), the API
    // client's requests with it.
    const p = await uiPage(['ui-language'], { server: 'http://srv:80' });
    p.sdkSocket();
    await p.apiFetch('/Items/i1');
    check('0.17 ui-language: the server\'s address with its default port: the socket and the requests still in the display language', p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' && p.sentLanguage(p.requests[0]) === 'fr', `${p.sockets[0].url} ${p.sentLanguage(p.requests[0])}`);
});
test('ui-language', async check => {
    const p = await uiPage(['ui-language']);
    const odd = { headers: new p.w.Set([['Authorization', MB_AUTH]]) };
    await p.w.fetch('http://srv/Items/i2', odd);
    check('0.17 ui-language: headers of a kind a copy would lose (a Set of pairs): the request sent as it is', p.requests[0].init === odd);
});
test('ui-language', async check => {
    // A display language with a region: Accept-Language as the SDK writes it; headers given as Headers, as pairs, or none.
    const p = await uiPage(['ui-language'], { lang: 'pt-br' });
    await p.w.fetch('http://srv/Items/i1', { headers: new p.w.Headers({ Authorization: MB_AUTH }) });
    await p.w.fetch('http://srv/Items/i2', { headers: [['Authorization', MB_AUTH]] });
    await p.w.fetch(new p.w.URL('http://srv/Items/i3'));
    await p.w.fetch('/Items/i4');
    check('0.17 ui-language: "pt-br,pt", whatever form the headers come in (Headers, pairs, none, a URL object, a relative address)', p.requests.length === 4 && p.requests.every(r => p.sentLanguage(r) === 'pt-br,pt'),
        p.requests.map(p.sentLanguage).join(' | '));
    check('0.17 ui-language: ...the other headers kept', p.requests[0].init.headers.get('authorization') === MB_AUTH && p.requests[1].init.headers.length === 2 && p.requests[1].init.headers[0][1] === MB_AUTH);
});
test('ui-language', async check => {
    const p = await uiPage(['ui-language']);
    const inits = [{ headers: { 'accept-language': 'de' } }, { headers: { Authorization: MB_AUTH } }, { headers: { Authorization: MB_AUTH } }, undefined];
    await p.w.fetch('http://srv/Items/i1', inits[0]); // the SDK's own, or a page's that chose one
    await p.w.fetch('config.json', inits[1]); // the web client's own files
    await p.w.fetch('http://elsewhere/Items', inits[2]); // another server
    const req = new Request('http://srv/Items/i2'); // jsdom has no Request: Node's
    await p.w.fetch(req);
    check('0.17 ui-language: left alone: a request with a language, the web client\'s files, another server, a Request object', p.requests.length === 4 &&
        p.requests[0].init === inits[0] && p.requests[1].init === inits[1] && p.requests[2].init === inits[2] && p.requests[3].input === req && p.requests[3].init === undefined && p.count() === 0,
        p.requests.map(r => r.input + ' ' + p.sentLanguage(r)).join(' | '));
    p.w.eval('new WebSocket("ws://srv/socket?ApiKey=token&ui-culture=de"); new WebSocket("ws://elsewhere/socket?ApiKey=t"); new WebSocket("ws://srv/web/socket")');
    check('0.17 ui-language: ...and a socket with a culture, elsewhere, or not the server\'s /socket', p.sockets.map(x => x.url).join() === 'ws://srv/socket?ApiKey=token&ui-culture=de,ws://elsewhere/socket?ApiKey=t,ws://srv/web/socket' && p.count() === 0);
});
test('ui-language', async check => {
    // An init whose members aren't all its own (a Request passed as the init, an object built on another): a copy of
    // its own members would send a POST as a GET, without its body.
    const p = await uiPage(['ui-language']);
    const built = Object.create({ method: 'POST', body: '{"Name":"x"}' });
    built.headers = { Authorization: MB_AUTH };
    const req = new Request('http://srv/Items/i2', { method: 'POST', body: '{}' }); // Node's, as above
    await p.w.fetch('http://srv/Items/i1', built);
    await p.w.fetch('http://srv/Items/i2', req);
    check('0.17 ui-language: an init with members it inherits (method, body), or a Request as the init, goes as it is', p.requests.length === 2 &&
        p.requests[0].init === built && p.requests[0].init.method === 'POST' && p.requests[1].init === req && p.count() === 0,
        p.requests.map(r => (r.init && r.init.method) + ' ' + p.sentLanguage(r)).join(' | '));
});
test('ui-language', async check => {
    // The browser's own language, as for everyone who hasn't picked one (globalize's default is navigator.language),
    // and the moment before jellyfin-web has set one: nothing touched.
    const runs = await Promise.all([uiPage(['ui-language'], { lang: 'en-us' }), uiPage(['ui-language'], { lang: 'de-de', browser: ['de-DE', 'de', 'en'] }), uiPage(['ui-language'], { lang: null })]);
    for (const p of runs) {
        p.sdkSocket();
        const init = { headers: { Authorization: MB_AUTH } };
        await p.w.fetch('http://srv/Items/i1', init);
        p.ok = p.sockets[0].url === 'ws://srv/socket?ApiKey=token' && p.requests[0].init === init && p.count() === 0;
    }
    check('0.17 ui-language: the display language the browser\'s own (en-us; de-de in German): socket and requests as they were', runs[0].ok && runs[1].ok, runs.map(p => p.sockets[0].url).join());
    check('0.17 ui-language: no display language set yet: as they were', runs[2].ok);
});
test('ui-language', async check => {
    const p = await uiPage([]);
    p.sdkSocket();
    await p.apiFetch('/Items/i1');
    check('0.17 ui-language: off: WebSocket and fetch left alone, the socket in the browser\'s language (the bug)', p.w.WebSocket === p.SocketStub && p.w.fetch === p.fetchStub &&
        p.sockets[0].url === 'ws://srv/socket?ApiKey=token' && p.sentLanguage(p.requests[0]) === null);
});
test('ui-language', async check => {
    // The display language changed in Settings: globalize sets <html lang>, then LANGUAGE_CHANGE updates the SDK, whose
    // update() reopens the socket (updateUrl). The new one is in the new language; back to the browser's, it has none.
    const p = await uiPage(['ui-language']);
    const svc = p.sdkSocket();
    p.setLang('de');
    svc.updateUrl('http://srv/socket?ApiKey=token');
    p.setLang('en-us');
    svc.updateUrl('http://srv/socket?ApiKey=token');
    p.setLang('ja');
    svc.initSocket(); // a reconnect after the connection dropped
    check('0.17 ui-language: each socket jellyfin-web opens is in the display language of that moment', p.sockets.map(x => x.url.replace('ws://srv/socket?ApiKey=token', '')).join() === '&ui-culture=fr,&ui-culture=de,,&ui-culture=ja' &&
        p.sockets.slice(0, 2).every(x => x.readyState === 3), p.sockets.map(x => x.url).join(' | '));
    await p.apiFetch('/Items/i1');
    p.setLang('fr');
    await p.apiFetch('/Items/i1');
    await p.apiFetch('/Items/i2');
    check('0.17 ui-language: requests follow it too, counted once a page for each language', p.requests.map(p.sentLanguage).join() === 'ja,fr,fr' && p.count() === 5, p.count());
});
test('ui-language', async check => {
    // A server with a base URL (the API client's address), and jellyfin-apiclient's own socket form.
    const p = await uiPage(['ui-language'], { server: 'http://srv/jellyfin/' });
    p.w.eval('new WebSocket("ws://srv/jellyfin/socket?api_key=token&deviceId=d1"); new WebSocket("ws://srv/socket?ApiKey=token"); new WebSocket("ws://srv/jellyfin/socket")');
    check('0.17 ui-language: under the server\'s base URL, in either form (?api_key=&deviceId=, none); outside it left alone',
        p.sockets.map(x => x.url).join() === 'ws://srv/jellyfin/socket?api_key=token&deviceId=d1&ui-culture=fr,ws://srv/socket?ApiKey=token,ws://srv/jellyfin/socket?ui-culture=fr', p.sockets.map(x => x.url).join(' | '));
    await p.apiFetch('/Items/i1');
    await p.w.fetch('http://srv/jellyfin/web/ConfigurationPage?name=x', { headers: { Authorization: MB_AUTH } });
    check('0.17 ui-language: ...and its API requests, not its /web/ files', p.sentLanguage(p.requests[0]) === 'fr' && p.sentLanguage(p.requests[1]) === null);
});
test('ui-language', async check => {
    // Checking: 12.4 (no language on the socket or the API client's requests) is the bug, and repaired.
    const p = await uiPage('f=&c=ui-language');
    p.sdkSocket();
    await p.apiFetch('/Items/i1');
    await wait(0);
    check('0.17 ui-language check: 12.4: the bug, told once, and repaired', checksOf(p) === 'ui-language:bug' && p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' &&
        p.sentLanguage(p.requests[0]) === 'fr', checksOf(p));
    p.w.close();
    // A Jellyfin that sends the language itself: a clean pass, and left as it is.
    const fixed = await uiPage('f=&c=ui-language');
    fixed.w.eval('new WebSocket("ws://srv/socket?ApiKey=token&ui-culture=fr")');
    const init = { headers: { Authorization: MB_AUTH, 'Accept-Language': 'fr' } };
    await fixed.w.fetch('http://srv/Items/i1', init);
    await wait(0);
    check('0.17 ui-language check: a Jellyfin sending the display language: a clean pass, nothing changed', checksOf(fixed) === 'ui-language:clean' && fixed.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' &&
        fixed.requests[0].init === init && fixed.count() === 0, checksOf(fixed));
});
test('ui-language', async check => {
    // Checking: requests that aren't the API client's (a plugin script's own fetch: no Authorization, or the token
    // alone, as DogEar's cover upload and Server Control Interface's requests carry it) are repaired but tell
    // nothing, with a language of their own or without; nor does anything while the two languages agree.
    const p = await uiPage('f=&c=ui-language');
    await p.w.fetch('http://srv/Plugins/x/Configuration');
    const own = { headers: { Authorization: MB_TOKEN, 'Accept-Language': 'fr' } };
    await p.w.fetch('http://srv/Audiobooks/Cover', own);
    await p.w.fetch('http://srv/Audiobooks/Cover', { headers: { Authorization: MB_TOKEN } });
    await p.w.fetch('http://srv/ServerControl/Sessions', { headers: [['accept', 'application/json'], ['authorization', MB_TOKEN.toLowerCase()]] });
    const same = await uiPage('f=&c=ui-language', { lang: 'en-us' });
    same.sdkSocket();
    await same.apiFetch('/Items/i1');
    await wait(0);
    check('0.17 ui-language check: another request: repaired, nothing told', checksOf(p) === '' && p.sentLanguage(p.requests[0]) === 'fr' && p.count() === 1);
    check('ui-language check: a plugin\'s fetch with the token alone: nothing told; repaired where it has no language', checksOf(p) === '' && p.requests[1].init === own &&
        p.sentLanguage(p.requests[2]) === 'fr' && p.sentLanguage(p.requests[3]) === 'fr' && p.count() === 1, checksOf(p));
    check('0.17 ui-language check: the languages agree: nothing told or changed', checksOf(same) === '' && same.sockets[0].url === 'ws://srv/socket?ApiKey=token' && same.count() === 0);
});
test('ui-language', async check => {
    // Watching (off): a Jellyfin that sends the language: nothing told or changed, still watching; another request
    // isn't touched either until the bug shows.
    const fixed = await uiPage('f=&w=ui-language');
    fixed.w.eval('new WebSocket("ws://srv/socket?ApiKey=token&culture=fr")');
    await fixed.apiFetch('/Items/i1', { 'Accept-Language': 'fr' });
    const init = {}, tokenOnly = { headers: { Authorization: MB_TOKEN } };
    await fixed.w.fetch('http://srv/Plugins/x/Configuration', init);
    await wait(0);
    check('0.17 ui-language watch: a Jellyfin without the bug: nothing told or changed, still watching', !fixed.posts.length && modeOf(fixed.w, 'ui-language') === 'watch' &&
        fixed.sockets[0].url === 'ws://srv/socket?ApiKey=token&culture=fr' && fixed.requests[1].init === init && fixed.count() === 0);
    await fixed.w.fetch('http://srv/Audiobooks/Cover', tokenOnly);
    await wait(0);
    check('ui-language watch: a plugin\'s fetch with the token alone: nothing told or changed, still watching', !fixed.posts.length && modeOf(fixed.w, 'ui-language') === 'watch' && fixed.requests[2].init === tokenOnly && fixed.count() === 0);
    fixed.w.close();
    // 12.4: the socket without a language is the bug: told, the fix back on, and that very socket repaired.
    const p = await uiPage('f=&w=ui-language');
    p.sdkSocket();
    await p.apiFetch('/Items/i1');
    await wait(0);
    check('0.17 ui-language watch: the bug told, the fix back on, that socket and later requests in the display language', checksOf(p) === 'ui-language:bug' && modeOf(p.w, 'ui-language') === 'fix' &&
        p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' && p.sentLanguage(p.requests[0]) === 'fr' && p.count() === 2, checksOf(p));
});
test('ui-language', async check => {
    // One fetch wrapper for every fix: with parental-refusal on too (it hears the answers), a refused request goes in
    // the display language and parental-refusal still hears the refusal (and signs out).
    const p = await uiPage(['ui-language', 'parental-refusal'], { server: 'http://srv', status: url => (/\/Users\/Me$/.test(url) ? 403 : 200) });
    p.w.Events = jellyfinEvents(); // set by jellyfin-web's init, after this script
    await p.apiFetch('/Users/Me');
    await wait(20);
    check('0.17 ui-language: one fetch wrapper: parental-refusal still hears the refusal, sent in the display language', appliedCount(p.w, 'parental-refusal') === 1 && p.requests.length === 1 && p.sentLanguage(p.requests[0]) === 'fr', `${appliedCount(p.w, 'parental-refusal')} ${p.requests.map(r => r.input).join(' | ')}`);
});
test('ui-language', async check => {
    // A fix failing on a fetch (ui-language reading a request that throws when read) or on its answer
    // (parental-refusal reading ApiClient, here throwing): the request still goes and is answered, each failure listed.
    const p = await uiPage(['ui-language', 'parental-refusal'], { server: 'http://srv', status: url => (/\/Users\/Me$/.test(url) ? 403 : 200) });
    p.w.Events = jellyfinEvents();
    const odd = { get href() { throw new Error('no href'); }, toString() { return 'http://srv/System/Info'; } };
    const sent = await p.w.fetch(odd).then(() => 'answered', e => 'failed: ' + e.message);
    await p.apiFetch('/System/Info'); // ui-language's first applied (and its report, which reads ApiClient) before
    await wait(20);
    Object.defineProperty(p.w, 'ApiClient', { get() { throw new Error('no client'); }, configurable: true });
    await p.apiFetch('/Users/Me');
    await wait(20);
    const failed = p.w.__webClientFixes.failed;
    check('ui-language: a fix failing on a fetch or on its answer: the requests still sent and answered, each failure listed and nothing else', sent === 'answered' && p.requests.length === 3 && failed.join(' | ') === 'could not hook a fetch: no href | could not hook a request\'s answer: no client', sent + ' ' + p.requests.length + ' ' + failed.join(' | '));
});
test('ui-language', async check => {
    // A socket opened with an address that can't be read as text: the caller's error, not the fix's (the browser's
    // WebSocket gets it as given, and fails on it the same way): nothing listed. Then the fix failing on a socket
    // (here the browser's languages unreadable): the socket opened as asked, nothing thrown, the failure listed.
    const p = await uiPage(['ui-language']);
    const odd = { toString() { throw new Error('no address'); } };
    let oddThrew = null;
    try { new p.w.WebSocket(odd); } catch (e) { oddThrew = e; }
    const failed = p.w.__webClientFixes.failed;
    check('ui-language: a socket address that can\'t be read: handed to the browser\'s WebSocket as given, nothing listed', !oddThrew && p.sockets.length === 1 && p.sockets[0].url === odd && !failed.length, oddThrew + ' ' + p.sockets.length + ' ' + failed.join(' | '));
    Object.defineProperty(p.w.navigator, 'languages', { get: () => { throw new Error('no languages'); }, configurable: true });
    let threw = null;
    try { p.sdkSocket(); } catch (e) { threw = e; }
    check('ui-language: the fix failing on a socket: opened as asked, nothing thrown, the failure listed', !threw && p.sockets.length === 2 && p.sockets[1].url === 'ws://srv/socket?ApiKey=token' && failed.join(' | ') === 'could not hook a socket opening: no languages', threw + ' ' + p.sockets.map(x => String(x.url === odd ? 'odd' : x.url)).join() + ' ' + failed.join(' | '));
});
