// The page script (sci.js) in a simulated jellyfin-web (jsdom), against a fake server that restarts: it goes down,
// answers 503 while it starts, and comes back with a new boot id.
// Run: node sci.test.js (jsdom from the repository's node_modules)
'use strict';
// First, before jsdom: the run on a virtual clock, as the page suites' (pages.js).
const virtualClock = require('../../../tools/virtual-clock');
const fs = require('fs');
const path = require('path');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');
const { checks } = require('../../../tools/checks');
const { wait, nowUtc, loseFocus } = require('./pages');

const code = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Web/sci.js'), 'utf8');

const { check, run } = checks({ onPass: () => virtualClock.progress() });
async function until(fn, ms = 2000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (fn()) { return true; }
        await wait(10);
    }
    return !!fn();
}
// The dialog's button can be pressed: the server has said what a restart or a shutdown interrupts.
const armed = t => until(() => t.dialog() && !t.dialog().querySelector('[data-act="go"]').disabled);

// The window's clock stopped at start; moved by setting now on what it returns.
function fakeDate(w, start) {
    const RealDate = w.Date, clock = { now: start };
    w.Date = class extends RealDate {
        constructor(...a) {
            if (a.length) {
                super(...a);
            } else {
                super(clock.now);
            }
        }
        static now() { return clock.now; }
    };
    return clock;
}

// Closed only once its pending answers are in: a promise settling into a closed window has no location. Before it
// closes, what the script changed on the page's shared objects, after all the test made it do, is noted (below).
async function shut(w) {
    await wait(80);
    const win = w.w || w;
    const changes = changedSince(win).filter(k => !EXPECTED_CHANGES.includes(k));
    if (changes.length) {
        unexpectedChanges.push(changes.join(', '));
    }
    win.close();
}

class Loader extends ResourceLoader {
    fetch(url) {
        return url.includes('/ServerControlInterface/sci.js') ? Promise.resolve(Buffer.from(code)) : null;
    }
}

// The shared functions sci.js wraps: the browser's (jellyfin-web's SDK sends with XMLHttpRequest, its older ApiClient
// with fetch, and its live connection is a WebSocket). Add one only on purpose, and say why in the commit (the root
// CLAUDE.md, Scripts every device loads). Besides them, the script adds its own global and changes nothing else on the
// page's shared objects, in any test window, whatever the test made it do.
const WRAPS = ['XMLHttpRequest.prototype.open', 'XMLHttpRequest.prototype.send', 'window.WebSocket', 'window.fetch'];
const EXPECTED_CHANGES = WRAPS.concat(['window.ServerControlInterface']);
const unexpectedChanges = [];

// Every property of window, document, history, navigator, console and JSON, of the prototypes the page's scripts share,
// and of jellyfin-web's ApiClient, as its descriptor (a value, a getter, a setter or a flag changed, a property added or
// removed: each shows). jsdom's named properties (a getter on window for each element id, giving that element) are left
// out; a value set under an element's id still shows.
const surfacesBefore = new WeakMap();
function surfacesOf(w) {
    const surfaces = {
        window: w, document: w.document, history: w.history, navigator: w.navigator, console: w.console, JSON: w.JSON,
        'XMLHttpRequest.prototype': w.XMLHttpRequest.prototype, 'WebSocket.prototype': w.WebSocket.prototype,
        'EventTarget.prototype': w.EventTarget.prototype, 'Node.prototype': w.Node.prototype, 'Element.prototype': w.Element.prototype,
        'HTMLElement.prototype': w.HTMLElement.prototype, 'Document.prototype': w.Document.prototype, 'History.prototype': w.History.prototype,
        'Storage.prototype': w.Storage.prototype, 'Event.prototype': w.Event.prototype, 'Promise.prototype': w.Promise.prototype,
        'Object.prototype': w.Object.prototype, 'Array.prototype': w.Array.prototype, 'Function.prototype': w.Function.prototype,
        'Navigator.prototype': w.Navigator.prototype, 'HTMLMediaElement.prototype': w.HTMLMediaElement.prototype,
        'MutationObserver.prototype': w.MutationObserver.prototype,
        ApiClient: w.ApiClient
    };
    const all = new Map();
    for (const [name, obj] of Object.entries(surfaces)) {
        for (const key of Object.getOwnPropertyNames(obj)) {
            const desc = Object.getOwnPropertyDescriptor(obj, key);
            const named = obj === w && desc.get && w.document && w.document.getElementById(key);
            if (!named || desc.get.call(w) !== named) {
                all.set(name + '.' + key, desc);
            }
        }
    }
    return all;
}

function changedSince(w) {
    const before = surfacesBefore.get(w);
    const after = surfacesOf(w);
    return [...new Set([...before.keys(), ...after.keys()])].filter(k => {
        const a = before.get(k), b = after.get(k);
        return !a || !b || !Object.is(a.value, b.value) || a.get !== b.get || a.set !== b.set
            || a.writable !== b.writable || a.enumerable !== b.enumerable || a.configurable !== b.configurable;
    }).sort();
}

// The time from start to the first request to a path after it, then from each to the next, in ms: said as "3000, 1000" for
// a check's detail, and whether they are the waits given, each up to 100 ms late (the virtual clock's switches; a busy
// machine in real time) or 2 ms early (in real time, Date.now can see a timer of Node's run 1 ms early).
function waitsOf(server, path, start) {
    const at = server.requests.filter(r => r.url.includes(path) && r.at >= start).map(r => r.at);
    const waits = at.map((t, i) => t - (i ? at[i - 1] : start));
    return { said: waits.join(', '), are: (...ms) => waits.length === ms.length && ms.every((m, i) => waits[i] >= m - 2 && waits[i] <= m + 100) };
}

// How many times the page asked the server for its state (/Status).
function statusReads(server) {
    return server.requests.filter(r => /ServerControlInterface\/Status/.test(r.url)).length;
}

// The server's plan as /Status and its own answer have it, with its id: another for each plan a test puts there.
const planIds = new Map();
function planOf(server) {
    if (server.plan && !planIds.has(server.plan)) {
        planIds.set(server.plan, 'plan-' + (planIds.size + 1));
    }
    return server.plan && Object.assign({ Id: planIds.get(server.plan) }, server.plan);
}

function statusOf(server) {
    return {
        BootId: server.boot, InContainer: server.inContainer !== false, PendingRestart: 'pendingRestart' in server ? server.pendingRestart : server.waiting.length > 0,
        WaitingPlugins: server.waiting, FailedPlugins: server.failed, Streams: server.streams, Tasks: server.tasks,
        // The start running now: the newest entry's, once the server has noted it (readyUtc set: not yet).
        ReadyUtc: server.readyUtc || (server.history[0] ? server.history[0].ReadyUtc : null),
        Plan: planOf(server), TypicalSeconds: server.typical, History: server.history,
        CountdownMinutes: 7, ViewerMessage: 'Back soon.', Maintenance: server.maint, Alerts: server.alerts
    };
}

// A fake Jellyfin: up, down (connection refused), starting (its startup page's 503, with Retry-After), then up with a new
// boot id. Or behind a reverse proxy with nothing to pass on to: 'proxy503' (a bare 503), 'proxy404'; or 'silent', where
// nothing ever answers.
function makeServer() {
    return {
        boot: 'boot-1', state: 'up', admin: true, token: 'tok', userId: 'u1', waiting: [{ Name: 'DogEar', Version: '0.9.2.0', Status: 'Restart' }], failed: [],
        streams: [], tasks: [], plan: null, typical: 20, history: [], requests: [], restartRequests: 0, maint: null, alerts: null
    };
}

function respond(status, body, headers) {
    const h = {};
    Object.keys(headers || {}).forEach(k => { h[k.toLowerCase()] = headers[k]; });
    return Promise.resolve({ ok: status >= 200 && status < 300, status, headers: { get: k => h[k.toLowerCase()] || null },
        json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) });
}

// The headers come, the body never does, until the request is given up.
function headersOnly(init) {
    return respond(200, {}).then(r => Object.assign(r, { json: () => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => reject(new Error('aborted'))); }) }));
}

// jellyfin-web's own fetch, as jsdom has none: the fake server.
function fakeFetch(server) {
    return (input, init) => {
        const url = String(input);
        const method = (init && init.method) || 'GET';
        server.requests.push({ at: Date.now(), method, url, body: init && init.body, auth: init && init.headers && init.headers.Authorization });
        if (server.state === 'down') {
            return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (server.state === 'starting') {
            return respond(503, {}, { 'Retry-After': '005' });
        }
        if (server.statusSilent && /\/ServerControlInterface\/Status/.test(url)) {
            return new Promise(() => { /* never answered */ });
        }
        if (/^proxy/.test(server.state)) {
            return respond(+server.state.slice(5), {});
        }
        if (server.state === 'silent') {
            return new Promise((resolve, reject) => {
                server.held = (server.held || 0) + 1;
                if (init && init.signal) {
                    init.signal.addEventListener('abort', () => { server.held--; reject(new Error('aborted')); });
                }
            });
        }
        if (server.bodySilent && /\/ServerControlInterface\/(Ping|Maintenance)/.test(url)) {
            return headersOnly(init);
        }
        if (server.changeSilent && method !== 'GET') {
            return new Promise(() => { /* taken or not: never answered */ });
        }
        if (server.noPlugin && /\/ServerControlInterface\//.test(url)) {
            return respond(404, {});
        }
        if (/\/ServerControlInterface\/Ping/.test(url)) {
            const answer = () => respond(200, { bootId: server.boot, ready: server.pingReady !== false }); // false: a start not ready yet
            return server.pingDelay ? wait(server.pingDelay).then(answer) : answer();
        }
        if (/\/ServerControlInterface\/Maintenance/.test(url) && method === 'GET') {
            const m = server.maint;
            const body = m && m.On ? { On: true, Message: m.Message, UntilUtc: m.UntilUtc || null } : { On: false };
            if (server.maintGetFails) { // the next look only: a blip
                server.maintGetFails = false;
                return respond(503, {});
            }
            const delay = server.maintGetDelay; // the next look only: read now, answered later
            server.maintGetDelay = 0;
            return delay ? wait(delay).then(() => respond(200, body)) : respond(200, body);
        }
        if (/\/ServerControlInterface\/Maintenance/.test(url) && method === 'DELETE') {
            const answer = () => {
                server.maint = { On: false, Message: server.maint ? server.maint.Message : '' };
                return respond(200, server.maint);
            };
            return server.deleteDelay ? wait(server.deleteDelay).then(answer) : answer(); // the change made when it answers
        }
        if (server.refuse && /\/Items/.test(url)) {
            return respond(403, {}, server.refuse === 'plain' ? {} : { 'X-Sci-Maintenance': server.mark || '1', 'X-Application-Error-Code': 'ParentalControl' });
        }
        if (server.refuse === true && /\/Users\/AuthenticateByName/.test(url)) {
            return respond(403, {}, { 'X-Sci-Maintenance': '1' }); // a viewer's sign-in refused: the mark, no ParentalControl
        }
        if (/\/System\/Info\/Public/.test(url)) {
            return respond(200, { Id: 'x' });
        }
        if (/\/ServerControlInterface\/Status/.test(url)) {
            if (!(init && init.headers && init.headers.Authorization)) {
                return respond(401, {});
            }
            if (server.statusFails > 0) {
                server.statusFails--;
                return Promise.reject(new TypeError('Failed to fetch'));
            }
            if (server.statusStatus) {
                return respond(server.statusStatus, {});
            }
            const answer = statusOf(server);
            return server.statusDelay ? new Promise(r => setTimeout(r, server.statusDelay)).then(() => respond(200, answer)) : respond(200, answer);
        }
        if (/\/ServerControlInterface\/Restart/.test(url) && method === 'POST') {
            const body = JSON.parse(init.body);
            server.lastBody = body;
            const answer = () => {
                if (server.restartStatus) {
                    return respond(server.restartStatus, {});
                }
                if ((body.BootId && body.BootId !== server.boot)
                    || (body.Mode !== 'now' && 'Replaces' in body && server.plan && body.Replaces !== planOf(server).Id)) {
                    return respond(412, server.bare412 ? {} : { BootId: server.boot, Plan: server.plan ? planOf(server).Id : null }); // asked of the start before this one, or of another plan than there is
                }
                if (body.Mode === 'now') {
                    server.restartRequests++;
                    return respond(204, null);
                }
                server.plan = { Mode: body.Mode, AtUtc: body.Mode === 'idle' ? null : new Date(Date.now() + 5 * 60000).toISOString(), By: 'admin' };
                if (server.restartAnswerLost) { // taken, but the answer never came: the connection's failure, or a proxy's status
                    return typeof server.restartAnswerLost === 'number' ? respond(server.restartAnswerLost, {}) : Promise.reject(new TypeError('Failed to fetch'));
                }
                return respond(200, planOf(server));
            };
            const delay = server.restartDelay;
            server.restartDelay = 0;
            return delay ? wait(delay).then(answer) : answer();
        }
        if (server.lostDelete && method === 'DELETE') { // done, but the answer never came
            server.plan = null;
            server.maint = null;
            return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (/\/ServerControlInterface\/Restart/.test(url) && method === 'DELETE') {
            if (server.cancelStatus) {
                return respond(server.cancelStatus, {});
            }
            const one = /[?&]plan=([^&]*)/.exec(url);
            const answer = () => {
                if (!one || (server.plan && one[1] === planOf(server).Id)) { // the one named, not another since
                    server.plan = null;
                }
                return respond(204, null);
            };
            return server.deleteDelay ? wait(server.deleteDelay).then(answer) : answer();
        }
        if (/\/ServerControlInterface\/Shutdown/.test(url) && method === 'POST') {
            const answer = () => {
                if (server.shutdownStatus) {
                    return respond(server.shutdownStatus, {});
                }
                const boot = new URL(url).searchParams.get('boot');
                if (boot && boot !== server.boot) {
                    return respond(412, server.bare412 ? {} : { BootId: server.boot, Plan: server.plan ? planOf(server).Id : null });
                }
                server.shutdownRequests = (server.shutdownRequests || 0) + 1;
                return respond(204, null);
            };
            const delay = server.shutdownDelay;
            server.shutdownDelay = 0;
            return delay ? wait(delay).then(answer) : answer();
        }
        if (/\/System\/Restart/.test(url) && method === 'POST') {
            server.restartRequests++;
            return 'restartAnswer' in server ? Promise.resolve(server.restartAnswer) : respond(204, null);
        }
        return respond(404, {});
    };
}

async function open(opts = {}) {
    const server = opts.server || makeServer();
    if (opts.noToken) {
        server.token = null;
    }
    const errors = [];
    const navigations = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => {
        if (/navigation/i.test(e.message)) { navigations.push(e.message); } else { errors.push(e.message); }
    });
    vc.on('error', e => errors.push(String(e)));
    const query = opts.query || 'v=0.1.0.0&replace=1&card=1&reload=1&s=srv1';
    const html = `<!DOCTYPE html><html><head><title>Dashboard</title><script defer src="http://srv/ServerControlInterface/sci.js?${query}"></script></head>
        <body><div id="reactRoot"><div id="dashboardPage"><button id="restart" type="button"><svg data-testid="RestartAltIcon"></svg>Restart</button>
        <button id="shutdown" type="button"><svg data-testid="PowerSettingsNewIcon"></svg>Shut down</button>
        <button id="scan" type="button">Scan</button></div></div></body></html>`;
    const xhrSent = [];
    const dom = new JSDOM(html, {
        url: 'http://srv/web/index.html' + (opts.hash === undefined ? '#/dashboard' : opts.hash),
        runScripts: 'dangerously', resources: new Loader(), pretendToBeVisual: true, virtualConsole: vc,
        beforeParse(w) {
            // Short waits, but with ownWaits: the script's own, as devices get them.
            w.SCI_TEST_TIMING = opts.ownWaits ? {}
                : Object.assign({ poll: 20, reloadIn: 120, reportFor: 300, noRestartAfter: 300, lostCheck: 20, statusEvery: 100000, maintPoll: 30, answerIn: 1000, quietLook: 40 }, opts.timing);
            if (opts.session) {
                w.sessionStorage.setItem('sci-restart', JSON.stringify(opts.session));
            }
            if (opts.prefs) {
                w.localStorage.setItem('sci-prefs', JSON.stringify(opts.prefs));
            }
            // Signed in as server.userId with server.token: a test signs in as someone else by changing them.
            w.ApiClient = {
                accessToken: () => server.token,
                serverId: () => server.id || 'srv1',
                serverAddress: () => server.address || 'http://srv',
                getCurrentUserId: () => server.userId,
                getCurrentUser: () => { // who it was asked for, however late the answer
                    const user = { Policy: { IsAdministrator: server.admin } };
                    return server.userDelay ? wait(server.userDelay).then(() => user) : Promise.resolve(user);
                }
            };
            w.fetch = fakeFetch(server);
            // XMLHttpRequest's send, recorded (the script keeps the one it finds).
            w.XMLHttpRequest.prototype.send = function () { xhrSent.push(this); };
            // A WebSocket that never connects; tests deliver its messages.
            w.sockets = [];
            w.WebSocket = class FakeSocket extends w.EventTarget {
                constructor(url) { super(); this.url = url; w.sockets.push(this); }
            };
            w.WebSocket.OPEN = 1;
            surfacesBefore.set(w, surfacesOf(w));
            // After the snapshot: what a test takes away here (an older engine's), it puts back as it was before it shuts.
            if (opts.beforeScript) {
                opts.beforeScript(w);
            }
        }
    });
    const w = dom.window;
    // Jellyfin's own click handler, at React's root.
    const reactClicks = [];
    w.document.getElementById('reactRoot').addEventListener('click', e => reactClicks.push(e.target.id || e.target.tagName));
    await until(() => w.ServerControlInterface);
    await until(() => w.ServerControlInterface && w.ServerControlInterface.state().admin !== null);
    await wait(30);
    const card = () => w.document.getElementById('sciCard');
    const dialog = () => w.document.querySelector('.sciDialog');
    const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    return { w, doc: w.document, server, errors, navigations, reactClicks, xhrSent, card, dialog, click, dom };
}

// An older engine, as the script finds it before jellyfin-web's polyfills: no URL searchParams (Chrome 51),
// Object.assign (45), Element.closest (41), Element.matches (34: only webkitMatchesSelector) or fetch (42). Each is noted
// in taken as [object, key, descriptor], for the test to put back as it was.
function takeNewer(w, taken) {
    [[w.URL.prototype, 'searchParams'], [w.Object, 'assign'], [w.Element.prototype, 'closest'], [w.Element.prototype, 'matches'], [w, 'fetch']].forEach(([obj, key]) => {
        taken.push([obj, key, Object.getOwnPropertyDescriptor(obj, key)]);
        delete obj[key];
    });
}

// The server says it is restarting (or shutting down), on jellyfin-web's live connection.
function announce(t, type = 'ServerRestarting', socket = new t.w.WebSocket('ws://srv/socket')) {
    socket.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: type }) }));
}

// What a screen reader reads of the card: not what is aria-hidden.
function spokenOf(card) {
    const c = card.cloneNode(true);
    c.querySelectorAll('[aria-hidden="true"]').forEach(e => e.remove());
    return c.textContent;
}

async function restartThrough(t, opts = {}) {
    const { server, card } = t;
    // The server takes a moment to go down, then refuses, then starts, then is back with a new boot id.
    await wait(40);
    check('restart: card shows shutting down', card() && /restarting/i.test(card().textContent) && /Shutting down/.test(card().textContent), card() && card().textContent);
    server.state = 'down';
    await until(() => /offline/i.test(card().querySelector('b').textContent));
    check('restart: offline stage', /Jellyfin is offline/.test(card().textContent), card().textContent);
    check('restart: the tab title follows it', /↻ Restarting \d+:\d\d · Jellyfin/.test(t.doc.title), t.doc.title);
    server.state = 'starting';
    await until(() => /starting/i.test(card().querySelector('b').textContent));
    check('restart: starting stage (Jellyfin\'s 503)', /Jellyfin is starting/.test(card().textContent), card().textContent);
    check('restart: the current step is marked', card().querySelector('[aria-current="step"]').textContent === 'Starting');
    server.boot = 'boot-2';
    server.failed = opts.failed || [];
    server.waiting = [];
    server.history = [{ Seconds: 23.4, Kind: 'restart', ReadyUtc: nowUtc() }];
    server.statusDelay = 100;
    server.state = 'up';
    await until(() => /back/i.test(card().querySelector('b').textContent));
    server.statusDelay = 0;
    check('back: says it is checking the plugins until the server answers, no Done yet', /Checking the plugins/.test(card().textContent) &&
        !card().querySelector('[data-sci="done"]'), card().textContent);
    await until(() => !/Checking the plugins/.test(card().textContent));
}

run(async () => {
    // ---------------- a restart from start to end: the card, the button, the dialog, the report
    {
        const t = await open();
        const { w, doc, server, card, dialog, click, reactClicks } = t;
        check('load: exposes its API, knows the user is an administrator and the boot id',
            w.ServerControlInterface.state().admin === true && w.ServerControlInterface.state().knownBoot === 'boot-1', JSON.stringify(w.ServerControlInterface.state()));
        check('load: sockets are still sockets', new w.WebSocket('ws://srv/socket') instanceof w.WebSocket);

        // Jellyfin's Restart button opens the dialog, and Jellyfin's own handler never sees the click.
        click(doc.querySelector('#restart svg'));
        check('button: the dialog opens', !!dialog());
        check('button: Jellyfin\'s own handler doesn\'t run', reactClicks.length === 0, reactClicks.join());
        click(doc.getElementById('scan'));
        check('button: other buttons are untouched', reactClicks.join() === 'scan', reactClicks.join());
        await until(() => /Waiting for this restart/.test(dialog().textContent));
        check('dialog: names the plugins waiting for the restart', /DogEar 0\.9\.2\.0/.test(dialog().textContent), dialog().textContent);
        check('dialog: nobody watching -> Now is picked', dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        check('dialog: the button says what it does', dialog().querySelector('[data-act="go"]').textContent === 'Restart now');
        check('dialog: the message comes from the settings, hidden for Now',
            dialog().querySelector('[data-part="message"]').value === 'Back soon.' && dialog().querySelector('[data-part="messageBox"]').hidden);
        check('dialog: minutes from the settings', dialog().querySelector('[data-part="minutes"]').value === '7');
        click(dialog().querySelector('[data-mode="countdown"]'));
        check('dialog: picking a countdown shows the message and names the time', !dialog().querySelector('[data-part="messageBox"]').hidden &&
            dialog().querySelector('[data-act="go"]').textContent === 'Restart in 7 minutes', dialog().querySelector('[data-act="go"]').textContent);
        click(dialog().querySelector('[data-mode="now"]'));
        click(dialog().querySelector('[data-act="go"]'));
        await until(() => server.restartRequests === 1);
        const post = server.requests.find(r => r.method === 'POST');
        check('dialog: Now asks the plugin to restart, signed in', post && /ServerControlInterface\/Restart$/.test(post.url) && post.auth === 'MediaBrowser Token="tok"', JSON.stringify(post));
        check('dialog: closes', await until(() => !dialog()));

        // A reload during the restart: the browser asks first.
        await restartThrough(t);
        check('back: says so, with the server\'s own time', /Jellyfin is back/.test(card().textContent) && /Restarted in 23 seconds/.test(card().textContent), card().textContent);
        check('back: every plugin loaded', /Every plugin loaded/.test(card().textContent), card().textContent);
        check('back: reload offered and counting down', /Reloading the page in/.test(card().textContent) && !!card().querySelector('[data-sci="stay"]'));
        check('back: title', doc.title === '✓ Jellyfin is back', doc.title);
        await until(() => t.navigations.length > 0, 1000);
        check('back: the page reloads itself', t.navigations.length === 1, t.navigations.join());
        check('back: the report is kept for after the reload', JSON.parse(w.sessionStorage.getItem('sci-restart')).phase === 'report');
        check('no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(w);
    }

    // ---------------- wraps
    {
        // As it loads, it wraps exactly the listed shared functions (and every window is checked again as it closes).
        const t = await open();
        const changes = changedSince(t.w);
        check('wraps: exactly the listed shared functions, and its own global', JSON.stringify(changes) === JSON.stringify(EXPECTED_CHANGES.slice().sort()), changes.join(', '));
        // A GET goes straight through, its answer untouched.
        const r = await t.w.fetch('http://srv/System/Info/Public');
        check('wraps: fetch passes other requests through, with their answer', r.status === 200 && (await r.json()).Id === 'x' && !t.dialog());
        // A shutdown sent with XMLHttpRequest is held for the dialog's shut-down form; let go, it is sent, and followed
        // once it succeeds.
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Shutdown');
        xhr.send();
        const heldFirst = t.xhrSent.length === 0 && !!t.dialog() && /Shut down Jellyfin/.test(t.dialog().textContent);
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => !t.dialog(), 500);
        const sent = t.xhrSent.length === 1 && !t.dialog();
        Object.defineProperty(xhr, 'status', { value: 204 });
        xhr.getResponseHeader = () => null;
        xhr.dispatchEvent(new t.w.Event('load'));
        await until(() => t.card());
        check('wraps: a shutdown sent with XMLHttpRequest is held for the shut-down form, sent once let go, and followed once it succeeds',
            heldFirst && sent && !!t.card() && /shutting down/.test(t.card().textContent) && !t.server.shutdownRequests, heldFirst + ' ' + sent + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // With the dialog off, a shutdown goes at once, and is still followed.
        const t = await open({ query: 'v=1&replace=0&card=1&reload=1' });
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Shutdown');
        xhr.send();
        const atOnce = t.xhrSent.length === 1 && !t.dialog() && !t.card();
        Object.defineProperty(xhr, 'status', { value: 204 });
        xhr.getResponseHeader = () => null;
        xhr.dispatchEvent(new t.w.Event('load'));
        await until(() => t.card());
        check('wraps: dialog off: a shutdown sent with XMLHttpRequest goes at once, and is followed once it succeeds', atOnce && !!t.card() && /shutting down/.test(t.card().textContent), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // The wrap guard itself: a value the script would set on window under an element's id shows.
        const t = await open();
        const el = t.doc.createElement('p');
        el.id = 'sciProbe';
        t.doc.body.appendChild(el);
        const unset = !changedSince(t.w).includes('window.sciProbe');
        t.w.eval('window.sciProbe = document.getElementById("sciProbe")');
        const shows = changedSince(t.w).includes('window.sciProbe');
        delete t.w.sciProbe;
        el.remove();
        check('guard: an element\'s own id isn\'t a change, a value set under it is', unset && shows, unset + ' ' + shows);
        await shut(t);
    }

    // ---------------- restart requests
    {
        // Jellyfin's own restart request, sent with XMLHttpRequest (the SDK's axios): held for the dialog.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        let aborted = false;
        xhr.abort = () => { aborted = true; };
        xhr.send();
        check('xhr: held, the dialog opens', t.xhrSent.length === 0 && !!t.dialog());
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        check('xhr: Cancel aborts it, the dialog closes', aborted && !t.dialog() && t.xhrSent.length === 0);
        const other = new t.w.XMLHttpRequest();
        other.open('GET', 'http://srv/System/Info');
        other.send();
        check('xhr: other requests go straight through', t.xhrSent.length === 1);
        const again = new t.w.XMLHttpRequest();
        again.open('POST', 'http://srv/System/Restart');
        again.send();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => !t.dialog(), 500); // once the server says it is the same start
        check('xhr: Now lets Jellyfin\'s own request go', t.xhrSent.length === 2 && t.xhrSent[1] === again && t.server.restartRequests === 0);

        // Jellyfin's older ApiClient sends with fetch: held the same way.
        let settled = null;
        t.w.fetch('http://srv/System/Restart', { method: 'POST' }).then(r => { settled = 'sent ' + r.status; }, e => { settled = e.name; });
        await wait(20);
        check('fetch: held, the dialog opens', settled === null && !!t.dialog() && t.server.restartRequests === 0);
        await until(() => t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => settled !== null);
        check('fetch: scheduled instead, Jellyfin\'s request is cancelled', settled === 'AbortError' && t.server.restartRequests === 0 && t.server.lastBody.Mode === 'idle', settled);
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent));
        check('plan: the scheduled restart shows in the corner', /When nobody is watching/.test(t.card().textContent), t.card() && t.card().textContent);
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await until(() => !t.card());
        check('plan: Cancel removes it on the server', t.server.plan === null && t.server.requests.some(r => r.method === 'DELETE'));
        check('no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }
    {
        // A restart sent with fetch, held, then let go with Now: Jellyfin's own request goes, its caller gets the answer,
        // and the restart is followed.
        const t = await open();
        let settled = null;
        t.w.fetch('http://srv/System/Restart', { method: 'POST' }).then(r => { settled = r.status; }, e => { settled = e.name; });
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => settled !== null && t.card());
        check('wraps: a held fetch let go with Now: sent, answered, followed', settled === 204 && t.server.restartRequests === 1 && !!t.card() && /restarting/i.test(t.card().textContent), settled);
        await shut(t);
    }
    {
        // Replace off: a restart sent with fetch goes at once, and is followed once it succeeds.
        const t = await open({ query: 'v=1&replace=0&card=1&reload=1' });
        const r = await t.w.fetch('http://srv/System/Restart', { method: 'POST' });
        await until(() => t.card());
        check('wraps: replace off: a restart sent with fetch goes at once, and is followed', r.status === 204 && !t.dialog() && t.server.restartRequests === 1 && !!t.card() && /restarting/i.test(t.card().textContent));
        await shut(t);
    }
    {
        // Only jellyfin-web's live connection (/socket, with its query) is watched.
        const t = await open();
        const other = new t.w.WebSocket('ws://srv/other');
        other.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await wait(30);
        const ignored = !t.card();
        const live = new t.w.WebSocket('ws://srv/socket?api_key=tok&deviceId=d');
        live.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await until(() => t.card());
        check('wraps: only the live connection is watched (another socket\'s messages are left alone)', ignored && !!t.card() && /restarting/i.test(t.card().textContent));
        await shut(t);
    }
    {
        // jellyfin-web connected to another server too (its multiserver option): that server's restart goes as asked,
        // isn't followed once it succeeds, and its live connection isn't watched; this server's, by a relative address,
        // is held for the dialog.
        const t = await open();
        const r = await Promise.race([t.w.fetch('http://other:8096/System/Restart', { method: 'POST' }), wait(300).then(() => 'held')]);
        await wait(30);
        const went = r !== 'held' && r.status === 204 && !t.dialog() && !t.card();
        new t.w.WebSocket('ws://other:8096/socket?api_key=tok').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await wait(30);
        const unwatched = !t.card();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', '/System/Restart');
        xhr.send();
        check('wraps: another server\'s restart goes and isn\'t followed, nor its live connection watched; this server\'s is held', went && unwatched && t.xhrSent.length === 0 && !!t.dialog(),
            [went, unwatched, t.xhrSent.length, !!t.dialog()].join(' '));
        await shut(t);
    }
    {
        // A held XMLHttpRequest cancelled: abort() on a request never sent fires nothing (XHR spec), so the page's own
        // abort and loadend come from the wrapper, and axios (which rejects from onabort) hears of it.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        const heard = [];
        xhr.onabort = () => heard.push('abort');
        xhr.addEventListener('loadend', () => heard.push('loadend'));
        xhr.send();
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        check('xhr: a held request cancelled ends as aborted, once, so its caller hears of it', heard.join() === 'abort,loadend' && t.xhrSent.length === 0, heard.join());

        // A dialog that fails half way through opening lets the request go, as if never held, and the next one opens.
        t.doc.addEventListener = function () { throw new Error('broken'); };
        const broken = new t.w.XMLHttpRequest();
        broken.open('POST', 'http://srv/System/Restart');
        let threw = false;
        try {
            broken.send();
        } catch (e) {
            threw = true;
        }
        delete t.doc.addEventListener;
        check('dialog: one that fails to open lets the request go, as if never held', !threw && t.xhrSent.length === 1 && t.xhrSent[0] === broken && !t.dialog(), threw);
        const next = new t.w.XMLHttpRequest();
        next.open('POST', 'http://srv/System/Restart');
        next.abort = () => { next.aborted = true; };
        next.send();
        check('dialog: ...and the next restart request opens it', !!t.dialog() && !next.aborted);

        // A second request while the dialog is open is cancelled; its own abort failing doesn't send it after all.
        const second = new t.w.XMLHttpRequest();
        second.open('POST', 'http://srv/System/Restart');
        second.abort = () => { throw new Error('broken'); };
        const heardSecond = [];
        second.onabort = () => heardSecond.push('abort');
        second.addEventListener('loadend', () => heardSecond.push('loadend'));
        second.send();
        check('wraps: a request the holder cancelled isn\'t sent when the cancel fails', !t.xhrSent.includes(second) && !!t.dialog());
        check('xhr: ...and its caller still hears it end, aborted', heardSecond.join() === 'abort,loadend', heardSecond.join());
        await shut(t);
    }
    {
        // A fetch restart whose dialog fails to open goes, as if never held, and its caller has its answer.
        const t = await open();
        t.doc.addEventListener = function () { throw new Error('broken'); };
        const r = await Promise.race([t.w.fetch('http://srv/System/Restart', { method: 'POST' }), wait(500).then(() => 'pending')]);
        delete t.doc.addEventListener;
        check('dialog: one that fails to open lets a fetch go too, answered', r && r.status === 204 && t.server.restartRequests === 1 && !t.dialog(), r);
        await shut(t);
    }
    {
        // The dashboard's Restart button when the dialog fails to open: Jellyfin's own confirm takes the click.
        const t = await open();
        t.doc.addEventListener = function () { throw new Error('broken'); };
        t.click(t.doc.querySelector('#restart svg'));
        delete t.doc.addEventListener;
        check('button: a dialog that fails to open leaves the click to Jellyfin\'s own handler, with no error',
            t.reactClicks.length === 1 && !t.dialog() && t.errors.length === 0, t.reactClicks.join() + ' ' + t.errors.join(' | '));
        await shut(t);
    }
    {
        // A held request whose own abort throws: the restart the server announces is still followed.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { throw new Error('broken'); };
        xhr.send();
        new t.w.WebSocket('ws://srv/socket?api_key=tok').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await until(() => t.card());
        check('dialog: a held request whose cancel fails doesn\'t stop following the restart', !t.dialog() && !!t.card() && /restarting/i.test(t.card().textContent) && t.errors.length === 0,
            (t.card() && t.card().textContent) + ' ' + t.errors.join(' | '));
        await shut(t);
    }
    {
        // ...nor showing the plan the dialog made in its place.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { throw new Error('broken'); };
        xhr.send();
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent));
        check('dialog: a held request whose cancel fails doesn\'t stop the plan made in its place being shown', !t.dialog() && !!t.card() && /Restart scheduled/.test(t.card().textContent) && !t.xhrSent.includes(xhr),
            t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // A restart answered with no status (another script's fetch wrapper) isn't a success, and isn't followed.
        const server = makeServer();
        server.restartAnswer = undefined;
        const t = await open({ server, query: 'v=1&replace=0&card=1&reload=1' });
        await t.w.fetch('http://srv/System/Restart', { method: 'POST' });
        await wait(50);
        check('wraps: a restart answered with no status isn\'t followed', server.restartRequests === 1 && !t.card(), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // An XMLHttpRequest used again: each answer is its own request's (a refused shutdown isn't followed later).
        const t = await open({ query: 'v=1&replace=0&card=1&reload=1' });
        const xhr = new t.w.XMLHttpRequest();
        let status = 500;
        Object.defineProperty(xhr, 'status', { get: () => status });
        xhr.getResponseHeader = () => null;
        xhr.open('POST', 'http://srv/System/Shutdown');
        xhr.send();
        xhr.dispatchEvent(new t.w.Event('load'));
        xhr.open('GET', 'http://srv/System/Info');
        xhr.send();
        status = 200;
        xhr.dispatchEvent(new t.w.Event('load'));
        await wait(50);
        check('wraps: an XMLHttpRequest used again: each answer is its own request\'s', !t.card(), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // Not an administrator: nothing is held or shown.
        const server = makeServer();
        server.admin = false;
        const t = await open({ server, hash: '#/home' });
        t.click(t.doc.querySelector('#restart'));
        check('non-admin: the click reaches Jellyfin', !t.dialog() && t.reactClicks.join() === 'restart');
        const ws = new t.w.WebSocket('ws://srv/socket');
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await wait(30);
        check('non-admin: no card (Jellyfin\'s own notice is enough)', !t.card());
        check('non-admin: never asks for the server\'s state', !t.server.requests.some(r => /Status/.test(r.url)));
        await shut(t);
    }
    {
        // Both switches off for one: replace=0 leaves the button alone; card=0 shows nothing.
        const t = await open({ query: 'v=1&replace=0&card=0&reload=1' });
        t.click(t.doc.querySelector('#restart'));
        check('replace off: Jellyfin\'s button works as before', !t.dialog() && t.reactClicks.join() === 'restart');
        const ws = new t.w.WebSocket('ws://srv/socket');
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await wait(30);
        check('card off: no card', !t.card());
        await shut(t);
    }

    // ---------------- following a restart
    {
        // During a restart, leaving asks first.
        const t = await open();
        t.w.document.dispatchEvent(new t.w.Event('visibilitychange'));
        const ws = new t.w.WebSocket('ws://srv/socket?api_key=tok');
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await wait(30);
        check('socket: a restart from anywhere is followed', t.card() && /restarting/i.test(t.card().textContent));
        const before = new t.w.Event('beforeunload', { cancelable: true });
        t.w.dispatchEvent(before);
        check('leaving during a restart: the browser asks first', before.defaultPrevented);
        // A plugin fails to load: the report says so, in error text.
        await restartThrough(t, { failed: [{ Name: 'Broken', Version: '1.0.0.0', Status: 'Malfunctioned' }] });
        check('failed plugin: named', /A plugin failed to load/.test(t.card().textContent) && /Broken 1\.0\.0\.0/.test(t.card().textContent) &&
            !!t.card().querySelector('li.sciError'), t.card().textContent);
        check('failed plugin: title warns', /a plugin failed/.test(t.doc.title), t.doc.title);
        const stay = t.card().querySelector('[data-sci="stay"]');
        stay.focus();
        t.click(stay);
        check('stay: no reload, the report stays', t.navigations.length === 0 && /Broken/.test(t.card().textContent) && !!t.card().querySelector('[data-sci="done"]'));
        check('stay: focus moves to the report\'s Done, not to the top of the page', t.doc.activeElement === t.card().querySelector('[data-sci="done"]'),
            t.doc.activeElement && t.doc.activeElement.outerHTML.slice(0, 60));
        await wait(400);
        check('stay: a report with a failure doesn\'t go away by itself', !!t.card());
        t.click(t.card().querySelector('[data-sci="done"]'));
        check('done: card gone', !t.card() && t.w.sessionStorage.getItem('sci-restart') === null);
        const after = new t.w.Event('beforeunload', { cancelable: true });
        t.w.dispatchEvent(after);
        check('leaving afterwards: no question', !after.defaultPrevented);
        check('no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }
    {
        // Lost connection: the socket closes, the server is gone; it comes back as the same start.
        const t = await open();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card());
        check('lost: says the connection is lost, no stages', /Lost the connection/.test(t.card().textContent) && !t.card().querySelector('.sciSteps'), t.card() && t.card().textContent);
        const before = new t.w.Event('beforeunload', { cancelable: true });
        t.w.dispatchEvent(before);
        check('lost: leaving isn\'t held (it may never come back)', !before.defaultPrevented);
        t.server.state = 'up';
        await until(() => /Connected again/.test(t.card() ? t.card().textContent : ''));
        check('lost: the same start answers: connected again, no reload', t.navigations.length === 0);
        await until(() => !t.card(), 4000);
        check('lost: then the card goes', !t.card());
        await shut(t);
    }
    {
        // How often it asks, with the script's own waits. The live connection closes often with the server still there (a
        // page left, a moment without Wi-Fi): asked at once, it would say lost for each. Gone: asked every second.
        const t = await open({ ownWaits: true });
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        const closed = Date.now();
        ws.dispatchEvent(new t.w.Event('close'));
        await wait(2900);
        const early = t.card();
        await wait(3700);
        // The look that finds it gone, the card's own first look at once, then one a second.
        const looks = waitsOf(t.server, '/ServerControlInterface/Ping', closed);
        check('lost: the server is asked 3 s after the connection closed, not before, then every second while it is followed',
            !early && looks.are(3000, 0, 1000, 1000, 1000), looks.said);
        await shut(t);
    }
    {
        // A dropped connection (a moment without Wi-Fi) while the Restart dialog holds Jellyfin's request: the card says
        // the connection is lost, then connected again, and the dialog stays open, the request still held for it.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        const lost = !!t.card() && /Lost the connection/.test(t.card().textContent) && !!t.dialog() && !xhr.aborted;
        t.server.state = 'up';
        await until(() => t.card() && /Connected again/.test(t.card().textContent));
        check('lost: the Restart dialog stays open through a dropped connection, its request still held, while the card says lost, then connected again',
            lost && /Connected again/.test(t.card().textContent) && !!t.dialog() && !xhr.aborted && t.xhrSent.length === 0,
            lost + ' ' + !!t.dialog() + ' ' + xhr.aborted + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // ...and the server then saying it restarts, after all: the restart is under way, so the dialog closes and the
        // request it held is cancelled.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        announce(t);
        await until(() => t.card() && /restarting/.test(t.card().textContent));
        check('lost: ...then the server saying it restarts closes the dialog, cancelling its request', !t.dialog() && !!xhr.aborted && t.xhrSent.length === 0,
            !!t.dialog() + ' ' + xhr.aborted + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // The card off: a restart the server says is under way still closes the dialog, cancelling the request it held
        // (sent once the server is back, it would restart it again).
        const t = await open({ query: 'v=1&replace=1&card=0&reload=1' });
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        const held = !!t.dialog();
        announce(t);
        await wait(30);
        check('card off: a restart announced closes the dialog, cancelling its request', held && !t.dialog() && !!xhr.aborted && !t.card() && t.xhrSent.length === 0,
            held + ' ' + !!t.dialog() + ' ' + xhr.aborted);
        await shut(t);
    }
    {
        // ...and so does a shutdown the server says is under way. A shutdown the page asks for meanwhile is cancelled:
        // the dialog already open decides, as for a second restart request.
        const t = await open({ query: 'v=1&replace=1&card=0&reload=1' });
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        const held = !!t.dialog();
        const off = new t.w.XMLHttpRequest();
        off.open('POST', 'http://srv/System/Shutdown');
        off.abort = () => { off.aborted = true; };
        off.send();
        const second = !!off.aborted && !!t.dialog() && /Restart Jellyfin/.test(t.dialog().textContent) && t.xhrSent.length === 0;
        announce(t, 'ServerShuttingDown');
        await wait(30);
        check('card off: a shutdown asked while the Restart dialog is open is cancelled, and the dialog stays', held && second, held + ' ' + second);
        check('card off: a shutdown announced closes the dialog, cancelling its request', !t.dialog() && !!xhr.aborted && !t.card() &&
            t.xhrSent.length === 0, !!t.dialog() + ' ' + xhr.aborted + ' ' + t.xhrSent.length);
        await shut(t);
    }
    {
        // ...or the plugin answering as a new start not ready yet: a restart is under way after all, so it is followed as
        // one, and the dialog closes, cancelling the request it held (sent once the server is up, it would restart it
        // again). Once: a dialog opened while it starts (to plan another for later, say) stays.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        Object.assign(t.server, { state: 'up', boot: 'boot-2', pingReady: false });
        await until(() => t.card() && /Jellyfin is starting/.test(t.card().textContent));
        check('lost: ...then the plugin answering not ready, from a new start: followed as a restart; the dialog closes, cancelling its request',
            !t.dialog() && !!xhr.aborted && t.xhrSent.length === 0 && !!t.card().querySelector('.sciSteps'),
            !!t.dialog() + ' ' + xhr.aborted + ' ' + (t.card() && t.card().innerHTML.slice(0, 200)));
        t.w.ServerControlInterface.openRestartDialog();
        await wait(100); // five looks
        check('lost: ...once: a dialog opened while it starts stays', !!t.dialog() && /Jellyfin is starting/.test(t.card().textContent),
            !!t.dialog() + ' ' + (t.card() && t.card().textContent));
        t.dialog() && t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await shut(t);
    }
    {
        // ...but a bare 503 (a reverse proxy's, with Jellyfin out of its reach) proves no restart: the dialog and the
        // request it holds stay, and the same start answering again says so.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        t.server.state = 'starting';
        await until(() => t.card() && /Jellyfin is starting/.test(t.card().textContent));
        await wait(60);
        const stayed = !!t.dialog() && !xhr.aborted;
        t.server.state = 'up';
        await until(() => t.card() && /Connected again/.test(t.card().textContent));
        check('lost: ...but a bare 503 proves no restart: the dialog and its request stay, and the same start back says Connected again',
            stayed && !!t.dialog() && !xhr.aborted && t.xhrSent.length === 0, stayed + ' ' + !!t.dialog() + ' ' + xhr.aborted + ' ' + (t.card() && t.card().textContent));
        t.dialog() && t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await shut(t);
    }
    {
        // ...or back as a new start, unannounced (it restarted all the same): the dialog closes, cancelling its request,
        // so the reload's countdown and its Stay aren't under it.
        const t = await open({ timing: { reloadIn: 2500 } });
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => t.card() && t.card().querySelector('[data-sci="stay"]'), 1000);
        check('lost: ...or back as a new start: the dialog closes, cancelling its request, and the reload\'s Stay is on top', !t.dialog() && !!xhr.aborted &&
            !!t.card() && !!t.card().querySelector('[data-sci="stay"]'), !!t.dialog() + ' ' + xhr.aborted + ' ' + (t.card() && t.card().textContent));
        if (t.card() && t.card().querySelector('[data-sci="stay"]')) {
            t.click(t.card().querySelector('[data-sci="stay"]'));
        }
        await shut(t);
    }
    {
        // The restart never happens: the server keeps answering as the same start.
        const t = await open();
        t.w.ServerControlInterface.openRestartDialog('now');
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.card() && /didn't restart/.test(t.card().textContent), 2000);
        check('no restart: says so after a while', /didn't restart/.test(t.card().textContent), t.card() && t.card().textContent);
        check('no restart: the tab has the page\'s own title back', t.doc.title === 'Dashboard', t.doc.title);
        await shut(t);
    }
    {
        // ...its card hidden: the card shows again to say so, and its Done ends the restart followed (until then nothing
        // under it, a plan, maintenance mode or the health alerts, can show, and the look every 30 s waits).
        const t = await open();
        t.w.ServerControlInterface.openRestartDialog('now');
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.card());
        t.click(t.card().querySelector('[data-sci="hide"]'));
        const hidden = !t.card();
        await until(() => t.card(), 2000);
        const said = t.card() ? t.card().textContent : 'no card';
        const done = t.card() && t.card().querySelector('[data-sci="done"]');
        if (done) {
            t.click(done);
        }
        check('no restart, its card hidden: the card shows again to say so, and its Done ends the restart followed',
            hidden && /didn't restart/.test(said) && t.w.ServerControlInterface.state().mon === null, hidden + ' ' + said);
        await shut(t);
    }
    {
        // One look failing while a restart shuts down (the connection's, for a moment), then the same start answering:
        // the restart isn't under way yet, so it is still shutting down, not "Connected again, the server didn't restart".
        const t = await open();
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await until(() => t.card());
        const heading = () => t.card().querySelector('b').textContent;
        t.server.state = 'down';
        await until(() => /offline/.test(heading()));
        t.server.state = 'up';
        await until(() => !/offline/.test(heading()));
        check('restart: one look failing as it shuts down, then the same start: still shutting down, not connected again',
            heading() === 'Jellyfin is restarting' && !!t.card().querySelector('.sciSteps'), t.card().textContent);
        await shut(t);
    }
    {
        // A restart this page slept through, over by the time it asks: found by the Ping after the connection drops, or by
        // the status. Told as any restart, and the start it knows is kept current: the next restart isn't back the moment
        // the server, still going down, answers as before.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        const state = () => t.w.ServerControlInterface.state();
        const ws = new t.w.WebSocket('ws://srv/socket');
        const told = [];
        for (const [boot, notice] of [['boot-2', () => ws.dispatchEvent(new t.w.Event('close'))], ['boot-3', () => t.w.ServerControlInterface.refresh()]]) {
            t.server.history = [{ Seconds: 31, Kind: 'restart', ReadyUtc: new Date(Date.now() - 5 * 3600000).toISOString() }];
            t.server.boot = boot;
            await notice();
            await until(() => t.card() && /Every plugin loaded/.test(t.card().textContent), 500);
            told.push(state().knownBoot + ': ' + (t.card() ? t.card().textContent : 'no card'));
            const done = t.card() && t.card().querySelector('[data-sci="done"]');
            if (done) { t.click(done); }
        }
        check('lost: a restart over before the page asks, seen by the Ping or by the status: told, and when it was',
            told.length === 2 && told.every((x, i) => x.startsWith('boot-' + (i + 2)) && /It started again at \d/.test(x)), told.join(' / '));
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await wait(100);
        check('restart: after those, the next restart isn\'t back while the server answers as before',
            !!t.card() && t.card().querySelector('b').textContent === 'Jellyfin is restarting', t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // ...how long it took isn't known to this page, which never saw it down: only the server says (nothing for a crash).
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        const said = [];
        new t.w.MutationObserver(() => said.push(t.card() ? t.card().textContent : '')).observe(t.doc.body, { childList: true, subtree: true, characterData: true });
        t.server.history = [{ Seconds: null, Kind: 'unexpected', ReadyUtc: nowUtc() }];
        t.server.boot = 'boot-2';
        await t.w.ServerControlInterface.refresh();
        await until(() => t.card() && /Every plugin loaded/.test(t.card().textContent), 500);
        check('lost: a restart never seen down: no time of this page\'s own', !!t.card() && /Every plugin loaded/.test(t.card().textContent) && !said.some(x => /Restarted in/.test(x)), said.join(' / '));
        await shut(t);
    }
    {
        // ...found by the dialog's own first look: it was opened on the new start, so it stays, and the page isn't reloaded.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=1' });
        t.server.boot = 'boot-2';
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && /Nobody is watching/.test(t.dialog().textContent), 500);
        await wait(150);
        await t.w.ServerControlInterface.refresh();
        await wait(50);
        check('dialog: opened after a restart the page missed: it stays, and nothing reloads under it',
            !!t.dialog() && !t.card(), (t.dialog() ? 'open' : 'closed') + ' ' + (t.card() && t.card().textContent));
        t.server.state = 'down';
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        t.server.state = 'up';
        await until(() => t.card() && !/Lost the connection/.test(t.card().textContent));
        check('dialog: ...also when the connection drops for a moment meanwhile: no restart', !!t.dialog() && !!t.card() && /Connected again/.test(t.card().textContent), !!t.dialog() + ' ' + (t.card() && t.card().textContent));
        if (!t.dialog()) { t.w.ServerControlInterface.openRestartDialog(); }
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await wait(3100); // that card goes by itself
        await t.w.ServerControlInterface.refresh();
        await until(() => t.card() && /is back/.test(t.card().textContent), 500);
        check('dialog: ...closed, the restart is told', !!t.card() && /Jellyfin is back/.test(t.card().textContent), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // ...and closed while the connection is gone: once back, the restart is told, and its card stays its time.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0', timing: { reportFor: 6000 } });
        t.server.boot = 'boot-2';
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && /Nobody is watching/.test(t.dialog().textContent), 500);
        t.server.state = 'down';
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        t.server.state = 'up';
        await until(() => t.card() && /is back/.test(t.card().textContent));
        const told = t.card() && t.card().textContent;
        await wait(3100); // when the connection's own card goes
        check('dialog: ...closed while the connection is gone: the restart is told, and its card doesn\'t go as the connection\'s would',
            /is back/.test(told) && !!t.card() && /is back/.test(t.card().textContent), told + ' / ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // ...and a restart asked from it is followed from the start that runs, not back while that one still answers.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        t.server.boot = 'boot-2';
        t.w.ServerControlInterface.openRestartDialog('now');
        await until(() => t.dialog() && /Nobody is watching/.test(t.dialog().textContent), 500);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.card(), 500);
        await wait(100);
        check('dialog: ...a restart asked from it isn\'t back while that start still answers', !!t.card() && /Jellyfin is restarting/.test(t.card().textContent), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // A dialog whose first look failed, and one opened before the restart: told all the same.
        for (const failing of [true, false]) {
            const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
            if (failing) { t.server.statusStatus = 500; }
            t.w.ServerControlInterface.openRestartDialog();
            await wait(100);
            t.server.statusStatus = 0;
            t.server.boot = 'boot-2';
            await t.w.ServerControlInterface.refresh();
            await wait(100);
            if (failing) {
                t.click(t.dialog().querySelector('[data-act="cancel"]'));
                await t.w.ServerControlInterface.refresh();
            }
            await until(() => t.card() && /is back/.test(t.card().textContent), 500);
            check('dialog: ' + (failing ? 'its first look failed: a restart missed is told once it closes' : 'opened before the restart: it goes, and the restart is told'),
                !t.dialog() && !!t.card() && /Jellyfin is back/.test(t.card().textContent), !!t.dialog() + ' ' + (t.card() && t.card().textContent));
            await shut(t);
        }
    }
    {
        // ...the new start not ready yet, or without this plugin; with the card off, only the start it knows moves on.
        for (const [set, words] of [[s => { s.boot = 'boot-2'; s.pingReady = false; }, /starting/], [s => { s.noPlugin = true; }, /didn't load after the restart/]]) {
            const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
            set(t.server);
            new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.Event('close'));
            await until(() => t.card() && words.test(t.card().textContent), 500);
            const said = t.card() ? t.card().textContent : 'no card';
            check('lost: a new start not ready yet, or without the plugin: followed', words.test(said), said);
            await shut(t);
        }
        const t = await open({ query: 'v=1&replace=1&card=0&reload=1' });
        await t.w.ServerControlInterface.refresh();
        t.server.boot = 'boot-2';
        await t.w.ServerControlInterface.refresh();
        check('lost: with the card off, nothing shown, and the start it knows is the new one', !t.card() && t.w.ServerControlInterface.state().knownBoot === 'boot-2', t.w.ServerControlInterface.state().knownBoot);
        await shut(t);
    }
    {
        // The start it began from unknown (the server's answers failed as the page loaded): not back until it has been seen
        // down.
        const server = makeServer();
        server.noPlugin = true;
        const t = await open({ server });
        const unknown = t.w.ServerControlInterface.state().knownBoot === null;
        server.noPlugin = false;
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await wait(100);
        const stopping = !!t.card() && t.card().querySelector('b').textContent === 'Jellyfin is restarting';
        server.state = 'down';
        await until(() => /offline/.test(t.card().querySelector('b').textContent));
        server.boot = 'boot-2';
        server.state = 'up';
        await until(() => /back/.test(t.card().querySelector('b').textContent));
        check('restart: the start it began from unknown: still shutting down while the server answers, back once it was seen down',
            unknown && stopping && /Jellyfin is back/.test(t.card().textContent), unknown + ' ' + stopping + ' ' + t.card().textContent);
        await shut(t);
    }
    {
        // ...and never seen down (a restart that didn't happen, or one over between two looks of a tab in the
        // background): not followed for ever. It says what is known, and its Done ends it.
        const server = makeServer();
        server.noPlugin = true;
        const t = await open({ server });
        server.noPlugin = false;
        announce(t);
        await until(() => t.card() && !t.w.ServerControlInterface.state().mon.phase.includes('stopping'), 1500);
        const said = t.card().textContent;
        const leaving = new t.w.Event('beforeunload', { cancelable: true });
        t.w.dispatchEvent(leaving);
        const looks = server.requests.length;
        await wait(100);
        check('restart: the start it began from unknown and never seen down: after a while it says it can\'t tell, not that it didn\'t restart, asks no more, and lets the page go',
            /Jellyfin is answering/.test(said) && /can't tell whether it restarted/.test(said) && !/didn't/.test(said) && !leaving.defaultPrevented && server.requests.length === looks && t.doc.title === 'Dashboard', said + ' ' + t.doc.title);
        const done = t.card().querySelector('[data-sci="done"]');
        if (done) {
            t.click(done);
        }
        check('restart: ...its Done ends the restart followed', t.w.ServerControlInterface.state().mon === null);
        await shut(t);
    }
    {
        // A finished restart's report still showing (a plugin failed, so it stays): a server going down unannounced is
        // followed all the same.
        const t = await open({ session: { kind: 'restart', startedAt: Date.now() - 30000, phase: 'report', seconds: 21, failed: ['Broken 1.0.0.0'], stillWaiting: [], title: 'Dashboard' } });
        await until(() => t.card() && /failed to load/.test(t.card().textContent));
        const reportTitle = t.doc.title;
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => /Lost the connection/.test(t.card() ? t.card().textContent : ''), 1000);
        check('lost: with a finished restart\'s report still showing, the server going down unannounced is followed', !!t.card() && /Lost the connection/.test(t.card().textContent),
            t.card() && t.card().textContent);
        t.server.state = 'up';
        await until(() => t.card() && /Connected again/.test(t.card().textContent));
        check('lost: ...and connected again, the tab has the page\'s title back, not the report\'s', /a plugin failed/.test(reportTitle) && t.doc.title === 'Dashboard', reportTitle + ' / ' + t.doc.title);
        await shut(t);
    }
    {
        // Shutdown in Docker: stopped, then started again by Docker's restart policy.
        const t = await open();
        await t.w.ServerControlInterface.refresh();
        const ws = new t.w.WebSocket('ws://srv/socket');
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerShuttingDown' }) }));
        await wait(30);
        check('shutdown: says shutting down', /shutting down/.test(t.card().textContent));
        t.server.state = 'down';
        await until(() => /stopped/.test(t.card().textContent));
        check('shutdown: stopped, may start again in Docker', /Jellyfin has stopped/.test(t.card().textContent) && /Docker or Podman may start it again/.test(t.card().textContent), t.card().textContent);
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => /started again/.test(t.card().textContent));
        check('shutdown: started again', /Jellyfin started again/.test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // Reloaded after the card's reload: the report shows, then goes.
        const t = await open({ session: { kind: 'restart', startedAt: Date.now() - 30000, phase: 'report', seconds: 21, failed: [], stillWaiting: [] } });
        check('after reload: the report shows', t.card() && /Jellyfin is back/.test(t.card().textContent) && /Restarted in 21 seconds/.test(t.card().textContent), t.card() && t.card().textContent);
        await until(() => !t.card(), 1500);
        check('after reload: it goes by itself when all is well', !t.card());
        await shut(t);
    }
    {
        // Reloaded by hand while the server was still starting: it carries on.
        const server = makeServer();
        server.state = 'starting';
        const t = await open({ server, session: { kind: 'restart', startedAt: Date.now() - 5000, phase: 'offline', oldBoot: 'boot-1', wentDown: true } });
        await until(() => t.card() && /starting/.test(t.card().textContent));
        check('resumed: carries on following', /Jellyfin is starting/.test(t.card().textContent), t.card() && t.card().textContent);
        server.boot = 'boot-2';
        server.state = 'up';
        await until(() => /back/.test(t.card().querySelector('b').textContent));
        check('resumed: and sees it back', /Jellyfin is back/.test(t.card().textContent));
        await shut(t);
    }
    {
        // The plugin is gone after the restart (404 on its Ping), but Jellyfin is up.
        const t = await open();
        const ws = new t.w.WebSocket('ws://srv/socket');
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        t.server.state = 'down';
        await until(() => /offline/.test(t.card().querySelector('b').textContent));
        t.server.noPlugin = true;
        t.server.state = 'up';
        await until(() => /back/.test(t.card().querySelector('b').textContent));
        check('no plugin after: back, and says the plugin didn\'t load', /didn't load after the restart/.test(t.card().textContent), t.card().textContent);
        check('no plugin after: says nothing of every plugin loading (it couldn\'t ask)', !/Every plugin loaded/.test(t.card().textContent), t.card().textContent);
        await wait(500); // past the reload's countdown and the report's own end
        const stays = !!t.card() && !!t.card().querySelector('[data-sci="done"]') && t.navigations.length === 0;
        check('no plugin after: the page isn\'t reloaded (its script would be gone, and the card with it), and the card stays until Done', stays,
            t.navigations.length + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // The plugin off since an earlier restart, then on again: the stop the server has is that one's, over 15 minutes
        // before, not this restart's: when it started again is told, not how long it took.
        const t = await open();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.history = [{ Seconds: 3720, Kind: 'restart', ReadyUtc: nowUtc() }];
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        t.server.state = 'down';
        await until(() => /offline/.test(t.card().querySelector('b').textContent));
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => /Every plugin loaded/.test(t.card().textContent), 1000);
        check('back: a stop from long before isn\'t taken for this restart\'s', /It started again at \d/.test(t.card().textContent) && !/Restarted in/.test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // ...and never seen down (the computer asleep meanwhile): the server without the plugin is a new start.
        const t = await open();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.noPlugin = true;
        ws.dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await until(() => /back/.test(t.card().querySelector('b').textContent), 500);
        check('no plugin after, never seen down: back, and says the plugin didn\'t load', /didn't load after the restart/.test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // A finished restart's report isn't for whoever signs in next, in the same page or loaded again.
        const report = { kind: 'restart', startedAt: Date.now() - 30000, phase: 'report', seconds: 21, failed: ['Broken 1.0'], stillWaiting: [] };
        const t = await open({ session: Object.assign({}, report) });
        const had = !!t.card() && /Broken 1\.0/.test(t.card().textContent);
        t.server.token = null;
        await t.w.fetch('http://srv/System/Info/Public');
        await until(() => !t.card(), 500);
        check('report: signed out: it goes, and isn\'t kept', had && !t.card() && !t.w.sessionStorage.getItem('sci-restart'), had + ' ' + (t.card() && t.card().textContent));
        await shut(t);
        const server = makeServer();
        server.admin = false;
        const again = await open({ server, session: Object.assign({}, report) });
        await until(() => !again.card(), 500);
        check('report: loaded again by someone who isn\'t an administrator: it goes, and isn\'t kept', !again.card() && !again.w.sessionStorage.getItem('sci-restart'),
            again.card() && again.card().textContent);
        await shut(again);
    }
    {
        // ...reloaded by hand meanwhile, with the plugin here again: nothing left to say.
        const t = await open({ session: { kind: 'restart', startedAt: Date.now() - 30000, backAt: Date.now() - 5000, phase: 'report', seconds: 21, without: true, failed: null, stillWaiting: [] } });
        check('no plugin after: reloaded with the plugin there, the card doesn\'t say it didn\'t load', !t.card(), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // Reloaded by hand while the server was starting: jellyfin-web has its sign-in only after this script sees the
        // server back. The report still names the plugin that failed.
        const server = makeServer();
        server.state = 'starting';
        server.token = null;
        const t = await open({ server, session: { kind: 'restart', startedAt: Date.now() - 5000, phase: 'offline', oldBoot: 'boot-1', wentDown: true } });
        server.boot = 'boot-2';
        server.failed = [{ Name: 'Broken', Version: '1.0.0.0' }];
        server.state = 'up';
        await until(() => /back/.test(t.card().querySelector('b').textContent));
        await wait(100);
        const early = t.card().textContent;
        server.token = 'tok';
        await until(() => /failed to load/.test(t.card().textContent), 1000);
        check('resumed: back before jellyfin-web has its sign-in: waits for it, then names the plugin that failed',
            /Checking the plugins/.test(early) && /A plugin failed to load:Broken 1\.0\.0\.0/.test(t.card().textContent), early + ' / ' + t.card().textContent);
        await shut(t);
    }
    {
        // Never signed in there: it is reloaded all the same, and after the reload, signed in, asked again.
        const server = makeServer();
        server.token = null;
        const t = await open({ server, session: { kind: 'restart', startedAt: Date.now() - 30000, phase: 'starting', oldBoot: 'boot-0', wentDown: true } });
        await until(() => t.navigations.length > 0, 2000);
        const kept = JSON.parse(t.w.sessionStorage.getItem('sci-restart'));
        const reloaded = t.navigations.length;
        await shut(t);
        const after = makeServer();
        after.failed = [{ Name: 'Broken', Version: '1.0.0.0' }];
        const t2 = await open({ server: after, session: kept });
        await until(() => t2.card() && /failed to load/.test(t2.card().textContent), 1000);
        check('resumed: no sign-in at all: the page is reloaded, and what failed asked for after that', reloaded === 1 && !!t2.card() && /Broken 1\.0\.0\.0/.test(t2.card().textContent),
            reloaded + ' ' + (t2.card() && t2.card().textContent));
        await shut(t2);
    }
    {
        // A restart that took over half an hour (a long migration): its report is still shown after the reload.
        const t = await open({ session: { kind: 'restart', startedAt: Date.now() - 40 * 60000, backAt: Date.now() - 5000, phase: 'report', seconds: 2390, failed: ['Broken 1.0.0.0'], stillWaiting: [] } });
        check('after reload: a restart that took 40 minutes still has its report', !!t.card() && /Broken/.test(t.card().textContent), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // A reverse proxy with Jellyfin gone answers for it: a bare 503, or a 404 for everything. Offline, not starting.
        for (const state of ['proxy503', 'proxy404']) {
            const t = await open();
            announce(t);
            await until(() => t.card());
            t.server.state = state;
            await until(() => /is (offline|starting)/.test(t.card().querySelector('b').textContent));
            check('restart: a proxy\'s ' + state.slice(5) + ' with Jellyfin gone: offline, not starting', /offline/.test(t.card().querySelector('b').textContent), t.card().textContent);
            // Starting, then Jellyfin's bare 503 (its main server, not ready yet): still starting.
            t.server.state = 'starting';
            await until(() => /is starting/.test(t.card().querySelector('b').textContent));
            t.server.state = 'proxy503';
            await wait(100);
            check('restart: known to be starting, a bare 503 is Jellyfin\'s own, not ready yet: still starting', /is starting/.test(t.card().querySelector('b').textContent), t.card().textContent);
            await shut(t);
        }
    }
    {
        // The connection closed and the proxy answering with 404 for everything, or an error of its own (Cloudflare's 521):
        // Jellyfin is gone. A page of a proxy's own sign-in, or a refusal, says nothing.
        const seen = [];
        for (const state of ['proxy404', 'proxy521', 'proxy403']) {
            const t = await open();
            t.server.state = state;
            new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.Event('close'));
            await until(() => t.card(), 200);
            seen.push(t.card() ? t.card().querySelector('b').textContent : 'none');
            await shut(t);
        }
        check('lost: a proxy\'s 404 for everything, or its own 5xx: followed; its refusal isn\'t', seen.join() === 'Lost the connection to Jellyfin,Lost the connection to Jellyfin,none', seen.join());
    }
    {
        // Nothing answers at all, not even with an error: offline after a while, each look given up, so that they don't
        // use up the browser's connections to the server; then back.
        const t = await open({ timing: { answerIn: 60 } });
        announce(t);
        await until(() => t.card());
        t.server.state = 'silent';
        await until(() => /offline/.test(t.card().querySelector('b').textContent), 1000);
        const said = t.card().querySelector('b').textContent;
        await wait(300);
        const held = t.server.held;
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => /back/.test(t.card().querySelector('b').textContent), 1000);
        check('restart: no answer of any kind: offline, one look held at a time, and still seen back', /offline/.test(said) && held <= 1 && /back/.test(t.card().querySelector('b').textContent),
            said + ' ' + held + ' ' + t.card().textContent);
        await shut(t);
    }
    {
        // An answer that stops after its headers is no answer either: given up on, and asked again.
        const t = await open({ timing: { answerIn: 60 } });
        announce(t);
        await until(() => t.card());
        t.server.bodySilent = true;
        await until(() => /offline/.test(t.card().querySelector('b').textContent), 1000);
        t.server.bodySilent = false;
        t.server.boot = 'boot-2';
        await until(() => /back/.test(t.card().querySelector('b').textContent), 1000);
        check('restart: an answer whose body never comes: given up on, and the next look sees it back', /back/.test(t.card().querySelector('b').textContent), t.card().textContent);
        await shut(t);
    }
    {
        // Up, its /Status alone never answered: given up on too, or the card would check the plugins, and the page wait for
        // its reload, for as long as the connection stands.
        const t = await open({ timing: { answerIn: 60 } });
        announce(t);
        await until(() => t.card());
        t.server.statusSilent = true;
        t.server.boot = 'boot-2';
        await until(() => t.navigations.length > 0, 1500);
        check('back: /Status never answered: given up on, the page reloaded all the same', t.navigations.length === 1, t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // The server restarted while this computer slept: woken, the page finds the connection lost, then a new start, in
        // seconds. It says when the server restarted, not that it took those seconds.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        t.server.state = 'down';
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost/.test(t.card().textContent));
        const ready = new Date(Date.now() - 5 * 3600000);
        t.server.history = [{ Seconds: 31, Kind: 'restart', ReadyUtc: ready.toISOString() }];
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => t.card() && /Every plugin loaded/.test(t.card().textContent));
        const time = ready.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        check('lost: a restart slept through: when it was, not the seconds since the page lost it', t.card().textContent.includes('It started again at ' + time) && !/Restarted in/.test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // The server up, but this start not noted yet (its plugin list still being read): the entry before is another's.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        t.server.state = 'down';
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost/.test(t.card().textContent));
        t.server.history = [{ Seconds: 31, Kind: 'restart', ReadyUtc: new Date(Date.now() - 9 * 86400000).toISOString() }];
        t.server.readyUtc = nowUtc();
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => t.card() && /Every plugin loaded/.test(t.card().textContent));
        check('lost: this start not in the history yet: the one before isn\'t told as this one', /Restarted in/.test(t.card().textContent) && !/It started again at/.test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // ...or was off for hours, and started again just after this computer woke: not the seconds since then either.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        t.server.state = 'down';
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost/.test(t.card().textContent));
        t.server.history = [{ Seconds: 7240, Kind: 'restart', ReadyUtc: nowUtc() }];
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => t.card() && /Every plugin loaded/.test(t.card().textContent));
        check('lost: a server off for hours, back just after: when it was, not the seconds since the page lost it', /It started again at \d/.test(t.card().textContent) && !/Restarted in/.test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // jellyfin-web signed in to another server (multiserver), as an administrator there: none of this one's cards,
        // and its token isn't sent here. The same address in another case is this server.
        // So is it at an address of its own that jellyfin-web found by itself (its local one, on a page opened at its
        // public one): its restart request, sent there, is held too.
        const at = async (address, id, query) => {
            const server = makeServer();
            server.maint = { On: true, Message: 'Off', By: 'admin' };
            server.address = address;
            server.id = id;
            const t = await open({ server, query });
            await wait(60);
            const seen = [t.w.ServerControlInterface.state().admin, !!t.card(), server.requests.some(r => r.auth)].join();
            const restart = new t.w.XMLHttpRequest();
            restart.open('POST', address + '/System/Restart');
            restart.send();
            const held = !!t.dialog();
            await shut(t);
            return seen + ',' + held;
        };
        const other = await at('http://other:8096', 'srv2');
        const same = await at('HTTP://SRV', 'SRV1');
        const local = await at('http://192.168.1.10:8096', 'srv1');
        // A restart's report kept for the page, which then opens signed in to the other server.
        const server = makeServer();
        server.address = 'http://other:8096';
        server.id = 'srv2';
        const t = await open({ server, session: { kind: 'restart', startedAt: Date.now() - 30000, phase: 'report', oldBoot: 'boot-0', seconds: 20, failed: null, stillWaiting: [] } });
        await wait(600);
        check('multiserver: ...nor sent to ask what a restart did', !server.requests.some(r => r.auth), server.requests.filter(r => r.auth).map(r => r.url).join());
        await shut(t);
        check('multiserver: another server\'s administrator is nobody here, and their token stays there', other === 'false,false,false,false' && same === 'true,true,true,true', other + ' / ' + same);
        check('multiserver: this server at another address of its own is still this one', local === 'true,true,true,true', local);
        // Jellyfin writes its own address with its port, 80 too, which a request's address leaves out.
        const port = await at('http://192.168.1.10:80', 'srv1');
        check('multiserver: ...also at one that names the usual port', port === 'true,true,true,true', port);
        // An id kept by hand in data/device.txt, with the line end an editor leaves (Jellyfin takes it as it stands).
        const line = await at('http://192.168.1.10:8096', 'srv1\n', 'v=1&replace=1&card=1&reload=1&s=srv1%0A');
        check('multiserver: ...and whose id has a character an address escapes', line === 'true,true,true,true', line);
    }
    {
        // The restart card hidden: once the server is back it shows again, with the reload's countdown and Stay, so the
        // page isn't reloaded under anything typed on it with no warning.
        const t = await open();
        announce(t);
        await until(() => t.card());
        t.click(t.card().querySelector('[data-sci="hide"]'));
        const hidden = !t.card();
        t.server.state = 'down';
        await wait(60);
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => t.card() && t.card().querySelector('[data-sci="stay"]'), 1000);
        const stay = t.card() && t.card().querySelector('[data-sci="stay"]');
        if (stay) {
            t.click(stay);
        }
        await wait(250);
        check('hidden card: back, it shows again with the reload\'s countdown and Stay, which keeps the page',
            hidden && !!stay && t.navigations.length === 0 && !!t.card(), hidden + ' ' + !!stay + ' ' + t.navigations.length);
        await shut(t);
    }
    // A reload offered when something plays in the page (a restart doesn't stop players: they go on from what they have
    // loaded). A player as jellyfin-web leaves it: a source while an item is loaded, playing or paused, none after a stop.
    const playIn = (t, tag = 'audio') => {
        const el = t.doc.createElement(tag);
        el.setAttribute('src', 'http://srv/Audio/1/stream.mp3');
        t.doc.body.appendChild(el);
        return el;
    };
    const restartedWith = async (t, failed) => {
        announce(t);
        await until(() => t.card());
        t.server.state = 'down';
        await wait(60);
        t.server.boot = t.server.boot === 'boot-2' ? 'boot-3' : 'boot-2';
        t.server.failed = failed || [];
        t.server.waiting = [];
        t.server.history = [{ Seconds: 34, Kind: 'restart', ReadyUtc: nowUtc() }];
        t.server.state = 'up';
        await until(() => t.card() && /Restarted in 34 seconds/.test(t.card().textContent) && !/Checking/.test(t.card().textContent), 1000);
    };
    const OFFER = /Something was playing or open, so the page wasn't reloaded/;
    const goTo = (t, hash) => { t.w.location.hash = hash; }; // hashchange follows
    const said = t => t.navigations.length + ' ' + (t.card() && t.card().textContent);
    const offered = t => !!t.card() && OFFER.test(t.card().textContent) && !!t.card().querySelector('[data-sci="reload"]') && !!t.card().querySelector('[data-sci="done"]');
    {
        // The offer goes by itself, as over a film, and comes again at each page with nothing playing until it is answered.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t);
        check('playing: the card says how the restart went, and offers the reload', offered(t) && !/Reloading the page/.test(t.card().textContent), said(t));
        await wait(500);
        check('playing: no reload, and the card goes', t.navigations.length === 0 && !t.card(), said(t));
        goTo(t, '#/home');
        await wait(300);
        check('playing: another page while it plays: no card', t.navigations.length === 0 && !t.card(), said(t));
        el.removeAttribute('src');
        t.doc.title = 'Movies';
        goTo(t, '#/movies');
        const again = await until(() => offered(t), 1000);
        await wait(500);
        check('playing: ended, and another page: offered again, then gone again, no reload by itself', again && !t.card() && t.navigations.length === 0, again + ' ' + said(t));
        goTo(t, '#/home');
        await until(() => t.card(), 1000);
        check('playing: ...and at the page after', offered(t) && t.navigations.length === 0, said(t));
        t.click(t.card().querySelector('[data-sci="reload"]'));
        const kept = JSON.parse(t.w.sessionStorage.getItem('sci-restart')) || {};
        check('playing: Reload now reloads, the tab\'s title then that of the page', t.navigations.length === 1 && kept.title === 'Movies' && t.errors.length === 0,
            kept.title + ' ' + said(t) + ' ' + t.errors.join(' | '));
        await shut(t);
    }
    {
        // The video page counts by its address, whatever its player holds. Left while the card still shows, its player
        // stopping a moment later: the card stays its time from then.
        const t = await open({ hash: '#/video' });
        const el = playIn(t, 'video');
        await restartedWith(t);
        const waits = offered(t);
        await wait(150);
        goTo(t, '#/home');
        await wait(20);
        el.remove();
        await wait(250);
        check('playing: the video page counts, and leaving it keeps the offer', waits && offered(t) && t.navigations.length === 0, waits + ' ' + said(t));
        await shut(t);
    }
    {
        // The computer sleeps while the card shows: its clock jumps, and the card's time hasn't been seen.
        const t = await open();
        playIn(t);
        await restartedWith(t);
        const now = t.w.Date.now;
        t.w.Date.now = () => now.call(t.w.Date) + 3600000;
        await wait(100);
        const stays = offered(t);
        await until(() => !t.card(), 2500);
        check('playing: the computer slept while the card shows: it stays its time, then goes', stays && !t.card(), stays + ' ' + said(t));
        await shut(t);
    }
    for (const id of ['bookPlayer', 'comicsPlayer', 'pdfPlayer']) {
        // One of jellyfin-web's readers open over the page: a dialog of its own, gone once it is closed.
        const t = await open();
        const reader = t.doc.createElement('div');
        reader.id = id;
        t.doc.body.appendChild(reader);
        await restartedWith(t);
        const waits = offered(t);
        await wait(500);
        // It covers the card, whose time is counted from when it is closed: on the same page, which it is a step back to.
        const kept = offered(t);
        await wait(100);
        // Read on for long, then reloaded by hand, the reader still open.
        t.w.ServerControlInterface.state().mon.backAt -= 2 * 3600000;
        t.w.sessionStorage.setItem('sci-restart', JSON.stringify(t.w.ServerControlInterface.state().mon));
        t.w.dispatchEvent(new t.w.Event('pagehide'));
        const saved = JSON.parse(t.w.sessionStorage.getItem('sci-restart')) || {};
        check('reading: ' + id + ' open: the report is kept for a reload by hand, however long after the restart', Date.now() - saved.backAt < 60000, saved.backAt);
        reader.remove();
        await wait(20);
        const seen = offered(t);
        await wait(60);
        t.doc.body.appendChild(reader); // opened again as the card shows, and closed before its time was up
        await wait(180);
        reader.remove();
        await wait(150);
        check('reading: ' + id + ' opened and closed while the card shows: its time starts again', offered(t), said(t));
        t.w.ServerControlInterface.state().mon.backAt -= 2 * 3600000;
        await until(() => !t.card(), 2500);
        const gone = !t.card();
        const after = JSON.parse(t.w.sessionStorage.getItem('sci-restart')) || {};
        check('reading: ' + id + ' closed and the card gone by itself: the report is kept a while from then', Date.now() - after.backAt < 60000, after.backAt);
        goTo(t, '#/home');
        await until(() => t.card(), 1000);
        check('reading: ' + id + ' open: the reload is offered, once it is closed too, and again on the next page', waits && kept && seen && gone && offered(t) && t.navigations.length === 0, [waits, kept, seen, gone, said(t)].join(' '));
        await shut(t);
    }
    {
        // Something played during the countdown: offered then.
        const t = await open();
        await restartedWith(t);
        const counting = !!t.card() && /Reloading the page in/.test(t.card().textContent);
        playIn(t, 'video');
        await wait(250);
        check('playing: begun during the countdown: offered instead', counting && t.navigations.length === 0 && offered(t), counting + ' ' + said(t));
        await shut(t);
    }
    for (const button of ['done', 'hide']) {
        // Answered: not asked again.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t);
        const b = t.card().querySelector('[data-sci="' + button + '"]');
        if (b) { t.click(b); }
        const gone = !t.card();
        el.removeAttribute('src');
        goTo(t, '#/home');
        await wait(300);
        check('playing: ' + button + ' ends the offer', gone && !t.card() && t.navigations.length === 0, gone + ' ' + said(t));
        await shut(t);
    }
    {
        // Reload now, the server slow to answer: this page's timers go on meanwhile. The report is kept, and the reload one.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t);
        t.click(t.card().querySelector('[data-sci="reload"]'));
        await wait(500);
        check('playing: Reload now, slow to come: the report is kept for it', t.navigations.length === 1 && !!t.w.sessionStorage.getItem('sci-restart'), said(t));
        await shut(t);
        const t2 = await open();
        await restartedWith(t2);
        t2.click(t2.card().querySelector('[data-sci="reload"]'));
        await wait(500);
        check('back: Reload now during the countdown, slow to come: one reload', t2.navigations.length === 1, said(t2));
        await shut(t2);
    }
    {
        // A plugin that failed keeps a report up, but not over a film: gone after its time, and offered again.
        const t = await open({ hash: '#/video' });
        const el = playIn(t, 'video');
        await restartedWith(t, [{ Name: 'Broken', Version: '1.0.0.0', Status: 'Malfunctioned' }]);
        const shown = offered(t);
        await wait(500);
        const gone = !t.card();
        el.remove();
        goTo(t, '#/home');
        await until(() => t.card(), 1000);
        check('playing: a plugin failed: the card goes all the same, and comes again', shown && gone && offered(t) && /Broken/.test(t.card().textContent), [shown, gone, said(t)].join());
        await shut(t);
    }
    {
        // ...pressed just as another page is opened: that page's look comes after the click.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t);
        el.removeAttribute('src');
        goTo(t, '#/home');
        await wait(10);
        t.click(t.card().querySelector('[data-sci="reload"]'));
        await wait(600);
        check('playing: Reload now as another page opens: the report is kept for it', t.navigations.length === 1 && !!t.w.sessionStorage.getItem('sci-restart'), said(t));
        await shut(t);
    }
    {
        // Reload now, and the browser told to stop: the card is gone, the title the page's, and a later restart is kept.
        const t = await open();
        playIn(t);
        await restartedWith(t);
        t.click(t.card().querySelector('[data-sci="reload"]'));
        const closed = !t.card() && t.doc.title === 'Dashboard';
        announce(t);
        await until(() => t.card());
        const kept = JSON.parse(t.w.sessionStorage.getItem('sci-restart')) || {};
        check('playing: Reload now, then stopped: the page goes on as before', closed && kept.phase === 'stopping', closed + ' ' + kept.phase);
        await shut(t);
    }
    {
        // A song in a hidden tab: the report's time runs once it can be seen.
        const t = await open();
        playIn(t);
        let hidden = true;
        Object.defineProperty(t.doc, 'hidden', { get: () => hidden, configurable: true });
        await restartedWith(t, [{ Name: 'Broken', Version: '1.0.0.0', Status: 'Malfunctioned' }]);
        await wait(1000);
        const waited = !!t.card();
        t.doc.title = 'Movies'; // another page's since
        hidden = false;
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        await wait(200);
        const seen = !!t.card() && t.doc.title === 'Movies';
        await wait(300);
        check('playing: a report in a hidden tab waits to be seen, then goes after its time, the title the page\'s', waited && seen && !t.card(), waited + ' ' + seen + ' ' + said(t));
        delete t.doc.hidden;
        await shut(t);
    }
    {
        // The page reloaded by hand once the card has gone by itself: the report still shows, with the plugin that failed.
        // Not one from long ago (a tab the browser brings back the next day).
        const t = await open();
        playIn(t);
        await restartedWith(t, [{ Name: 'Broken', Version: '1.0.0.0', Status: 'Malfunctioned' }]);
        await until(() => !t.card(), 1000);
        const session = JSON.parse(t.w.sessionStorage.getItem('sci-restart'));
        await shut(t);
        const t2 = await open({ session });
        check('playing: reloaded by hand once the card has gone: the report shows', !!t2.card() && /Broken/.test(t2.card().textContent) && !offered(t2), t2.card() && t2.card().textContent);
        t2.click(t2.card() ? t2.card().querySelector('[data-sci="done"]') : t2.doc.body);
        check('playing: ...until it is closed', !t2.w.sessionStorage.getItem('sci-restart'));
        await shut(t2);
        session.backAt -= 24 * 3600000;
        const t3 = await open({ session });
        check('playing: ...and not the next day', !t3.card(), t3.card() && t3.card().textContent);
        await shut(t3);
    }
    {
        // Answered two hours later (a film): the report still shows after the reload, with the plugin that failed.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t, [{ Name: 'Broken', Version: '1.0.0.0', Status: 'Malfunctioned' }]);
        t.w.ServerControlInterface.state().mon.backAt -= 2 * 3600000;
        el.removeAttribute('src');
        goTo(t, '#/home');
        await wait(100);
        // The app put away with the card showing, and its page then thrown out: no pagehide comes.
        t.doc.dispatchEvent(new t.w.Event('visibilitychange', { bubbles: true }));
        const discarded = JSON.parse(t.w.sessionStorage.getItem('sci-restart'));
        t.w.ServerControlInterface.state().mon.backAt -= 2 * 3600000;
        t.w.dispatchEvent(new t.w.Event('pagehide'));
        const byHand = JSON.parse(t.w.sessionStorage.getItem('sci-restart')); // the page reloaded with the card showing
        t.click(t.card().querySelector('[data-sci="reload"]'));
        const session = JSON.parse(t.w.sessionStorage.getItem('sci-restart'));
        await shut(t);
        const t2 = await open({ session });
        check('playing: Reload now two hours later: the report shows after the reload', !!t2.card() && /Broken/.test(t2.card().textContent), t2.card() && t2.card().textContent);
        const t3 = await open({ session: byHand });
        const t4 = await open({ session: discarded });
        check('playing: ...and after its tab was put away and thrown out', !!t4.card() && /Broken/.test(t4.card().textContent), t4.card() && t4.card().textContent);
        await shut(t4);
        check('playing: ...and after a reload by hand', !!t3.card() && /Broken/.test(t3.card().textContent), t3.card() && t3.card().textContent);
        await shut(t3);
        await shut(t2);
    }
    {
        // Another card closed in between, "Connected again", isn't its answer.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t);
        await until(() => !t.card(), 1000);
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent), 1000);
        t.server.state = 'up';
        const again = await until(() => t.card() && /Connected again/.test(t.card().textContent), 1000);
        if (again) { t.click(t.card().querySelector('[data-sci="hide"]')); }
        const gone = !t.card();
        el.removeAttribute('src');
        goTo(t, '#/home');
        await until(() => t.card(), 1000);
        check('playing: another card closed meanwhile doesn\'t end the offer', again && gone && offered(t), again + ' ' + gone + ' ' + said(t));
        await shut(t);
    }
    for (const inside of [false, true]) {
        // A song whose stream broke off, left as it is by jellyfin-web when the server is down for its retry too: no reload by
        // itself (Play can bring a book of DogEar's back), but it doesn't keep the offer from coming again.
        const t = await open();
        const el = playIn(t);
        if (inside) { // Safari, with hls.js
            el.removeAttribute('src');
            el.appendChild(t.doc.createElement('source'));
        }
        Object.defineProperty(el, 'error', { value: { code: 2 } });
        await restartedWith(t);
        const first = offered(t);
        await until(() => !t.card(), 1000);
        goTo(t, '#/home');
        await until(() => t.card(), 1000);
        check('playing: a player whose stream failed' + (inside ? ', its source inside' : '') + ': offered, and again on the next page, no reload by itself', first && offered(t) && t.navigations.length === 0, first + ' ' + said(t));
        await shut(t);
    }
    {
        // Not over a dialog, and one offer for two restarts.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t);
        await until(() => !t.card(), 1000);
        await restartedWith(t);
        await until(() => !t.card(), 1000);
        t.w.ServerControlInterface.openRestartDialog();
        const opened = !!t.dialog();
        el.removeAttribute('src');
        goTo(t, '#/dashboard/settings');
        await wait(400);
        const underDialog = !t.card() && !!t.dialog();
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        goTo(t, '#/home');
        await until(() => t.card(), 1000);
        const again = offered(t);
        if (again) { t.click(t.card().querySelector('[data-sci="done"]')); }
        goTo(t, '#/movies');
        await wait(300);
        check('playing: the offer waits for a dialog, and is one for two restarts', opened && underDialog && again && !t.card(), [opened, underDialog, again, said(t)].join());
        await shut(t);
    }
    {
        // Signed out, then in as a viewer: the restart isn't theirs, nor the plugins its card names.
        const t = await open();
        const el = playIn(t);
        await restartedWith(t, [{ Name: 'Broken', Version: '1.0.0.0', Status: 'Malfunctioned' }]);
        await until(() => !t.card(), 1000);
        t.server.userId = 'u2';
        t.server.token = 'tok2';
        t.server.admin = false;
        t.w.dispatchEvent(new t.w.Event('hashchange'));
        await wait(60);
        el.removeAttribute('src');
        goTo(t, '#/home');
        await wait(400);
        check('playing: signed in as a viewer since: no card of a restart, no offer, nothing kept', !t.card() && t.navigations.length === 0 && !t.w.sessionStorage.getItem('sci-restart'), said(t));
        await shut(t);
    }
    {
        // The tab shown while a look is out sends another: only the latest look's answer counts, so the server back is
        // seen once (one report asked for, one sound), and an older answer can't undo it.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        announce(t);
        await until(() => t.card());
        t.server.state = 'down';
        await until(() => /offline/.test(t.card().querySelector('b').textContent));
        t.server.boot = 'boot-2';
        t.server.pingDelay = 150;
        t.server.state = 'up';
        await wait(40);
        const before = statusReads(t.server);
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        await until(() => /back/.test(t.card().querySelector('b').textContent), 1000);
        await wait(300);
        check('looks: two out at once (the tab shown meanwhile): back is seen once', /Jellyfin is back/.test(t.card().textContent) && statusReads(t.server) - before === 1,
            (statusReads(t.server) - before) + ' ' + t.card().textContent);
        await shut(t);
    }
    {
        // The start it knew unknown (its Ping failed as the page loaded) and the connection dropping: the server
        // answering again is the connection back, not a restart (no "Jellyfin is back", no reload in mid-playback).
        const server = makeServer();
        server.noPlugin = true;
        const t = await open({ server });
        const unknown = t.w.ServerControlInterface.state().knownBoot === null;
        server.noPlugin = false;
        const ws = new t.w.WebSocket('ws://srv/socket');
        server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => t.card() && /Lost the connection/.test(t.card().textContent));
        server.state = 'up';
        await until(() => t.card() && !/Lost the connection/.test(t.card().textContent), 1000);
        await wait(200);
        check('lost: the start it knew unknown, the server answering again: connected again, no reload, and the start is known now',
            unknown && !!t.card() && /Connected again/.test(t.card().textContent) && t.navigations.length === 0 && t.w.ServerControlInterface.state().knownBoot === 'boot-1',
            unknown + ' ' + t.navigations.length + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // A shutdown followed for over 5 minutes, the server still gone: leaving isn't held (it may never start again),
        // and it is looked for every 10 s rather than every second, still seen when Docker starts it again.
        const server = makeServer();
        server.state = 'down';
        const t = await open({ server, session: { kind: 'shutdown', startedAt: Date.now() - 6 * 60000, phase: 'offline', oldBoot: 'boot-1', wentDown: true } });
        await until(() => t.card() && /stopped/.test(t.card().textContent));
        const before = new t.w.Event('beforeunload', { cancelable: true });
        t.w.dispatchEvent(before);
        check('shutdown: stopped: leaving isn\'t held', !before.defaultPrevented);
        const pings = () => server.requests.filter(r => /ServerControlInterface\/Ping/.test(r.url)).length;
        const was = pings();
        await wait(300);
        const looks = pings() - was;
        server.boot = 'boot-2';
        server.state = 'up';
        await until(() => /started again/.test(t.card().textContent), 1000);
        check('shutdown: offline over 5 minutes: looked for every 10 s (200 ms here), not every second, and still seen started again',
            looks <= 2 && /Jellyfin started again/.test(t.card().textContent), looks + ' ' + t.card().textContent);
        await shut(t);
    }
    {
        // A shutdown followed, the server starting again: the card says it is starting, no longer that it may start.
        const server = makeServer();
        server.state = 'down';
        const t = await open({ server, session: { kind: 'shutdown', startedAt: Date.now() - 10000, phase: 'offline', oldBoot: 'boot-1', wentDown: true } });
        await until(() => t.card() && /Watching/.test(t.card().textContent));
        server.state = 'starting';
        await until(() => /starting/.test(t.card().querySelector('b').textContent), 1000);
        check('shutdown: starting again: no "Watching in case it starts again" under "Jellyfin is starting"', !/Watching|may start it again/.test(t.card().textContent),
            t.card().textContent);
        await shut(t);
    }
    {
        // A restart offline for over 5 minutes (Jellyfin failed to start, say): leaving isn't held, as for a shutdown.
        const server = makeServer();
        server.state = 'down';
        const t = await open({ server, session: { kind: 'restart', startedAt: Date.now() - 6 * 60000, phase: 'offline', oldBoot: 'boot-1', wentDown: true } });
        await until(() => t.card());
        const early = new t.w.Event('beforeunload', { cancelable: true });
        t.w.dispatchEvent(early);
        check('restart: offline over 5 minutes: leaving isn\'t held', !early.defaultPrevented);
        await shut(t);
    }
    {
        // A restart down for over 5 minutes in a crash loop (Docker starting it again and again): leaving isn't held
        // while it is starting either, and it is looked for every 10 s.
        const server = makeServer();
        server.state = 'starting';
        const t = await open({ server, session: { kind: 'restart', startedAt: Date.now() - 6 * 60000, phase: 'starting', oldBoot: 'boot-1', wentDown: true } });
        await until(() => t.card() && /starting/.test(t.card().querySelector('b').textContent));
        const leaving = new t.w.Event('beforeunload', { cancelable: true });
        t.w.dispatchEvent(leaving);
        const pings = () => server.requests.filter(r => /ServerControlInterface\/Ping/.test(r.url)).length;
        const was = pings();
        await wait(300);
        check('restart: starting, over 5 minutes in (a crash loop): leaving isn\'t held, looked for every 10 s', !leaving.defaultPrevented && pings() - was <= 2,
            leaving.defaultPrevented + ' ' + (pings() - was));
        await shut(t);
    }
    {
        // A shutdown said as one: the tab says shutting down while it is, and one that never happens isn't a restart.
        const t = await open();
        announce(t, 'ServerShuttingDown');
        await until(() => t.card());
        const title = t.doc.title;
        await until(() => /didn't/.test(t.card().textContent), 2000);
        check('shutdown: the tab says shutting down while it is; one that never happens says the shutdown didn\'t happen',
            /^↻ Shutting down \d+:\d\d · Jellyfin$/.test(title) && t.card().querySelector('b').textContent === 'Jellyfin didn\'t shut down' &&
            /so the shutdown didn't happen/.test(t.card().textContent), title + ' / ' + t.card().textContent);
        await shut(t);
    }
    {
        // The plugins waiting for a restart include ones turned off, which don't load: not said to be installed or updated.
        const server = makeServer();
        server.state = 'down';
        const t = await open({ server, session: { kind: 'restart', startedAt: Date.now() - 70000, phase: 'offline', oldBoot: 'boot-1', wentDown: true, typical: 20, waiting: ['Off 1.0.0.0'] } });
        await until(() => t.card());
        check('a slow restart: names the plugins changed for it', /A plugin changed for this restart is the usual cause:Off 1\.0\.0\.0/.test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // A dropped connection says nothing of how long a restart takes, early or late: nothing says one is under way.
        const said = [];
        for (const ago of [5000, 70000]) {
            const server = makeServer();
            server.state = 'down';
            const t = await open({ server, session: { kind: 'lost', startedAt: Date.now() - ago, phase: 'offline', oldBoot: 'boot-1', wentDown: true, typical: 20 } });
            await until(() => t.card());
            said.push(t.card().textContent);
            await shut(t);
        }
        check('lost: no "usually back in", nor "taking longer than usual" later', said.every(s => /Lost the connection/.test(s) && !/Usually back|Taking longer|log says/.test(s)),
            said.join(' / '));
    }
    {
        // Back while the tab is in the background, with the sound chosen: its audio context is closed once the tones
        // are over, not one more for the page's life each restart; even one left suspended (made outside a click, as
        // here: its clock never moves, so its tones never end).
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        const { w } = t;
        w.localStorage.setItem('sci-prefs', JSON.stringify({ notify: true }));
        let made = 0, closed = 0;
        w.AudioContext = class {
            constructor() { made++; this.currentTime = 0; this.destination = {}; }
            createOscillator() {
                return { frequency: {}, connect() {}, start() {}, stop() {} };
            }
            createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
            close() { closed++; return Promise.resolve(); }
        };
        Object.defineProperty(t.doc, 'hidden', { configurable: true, get: () => true });
        announce(t);
        await until(() => t.card());
        t.server.state = 'down';
        await wait(60);
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => /back/.test(t.card().querySelector('b').textContent), 1000);
        await wait(100);
        const playing = closed;
        await wait(1000);
        delete t.doc.hidden;
        delete w.AudioContext;
        check('notify: back in the background: the two tones, then their audio context closed (not before they are over), even one left suspended',
            made === 1 && playing === 0 && closed === 1, made + ' ' + playing + ' ' + closed);
        await shut(t);
    }
    {
        // An older engine whose audio context has no close(): no error, a second after the tones.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        const { w } = t;
        w.localStorage.setItem('sci-prefs', JSON.stringify({ notify: true }));
        w.webkitAudioContext = class {
            constructor() { this.currentTime = 0; this.destination = {}; }
            createOscillator() { return { frequency: {}, connect() {}, start() {}, stop() {} }; }
            createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
        };
        Object.defineProperty(t.doc, 'hidden', { configurable: true, get: () => true });
        announce(t);
        await until(() => t.card());
        t.server.state = 'down';
        await wait(60);
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => /back/.test(t.card().querySelector('b').textContent), 1000);
        await wait(1100);
        delete t.doc.hidden;
        delete w.webkitAudioContext;
        check('notify: an audio context with no close() (older engines): no error', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }

    // ---------------- maintenance mode
    const maintOn = { On: true, Message: 'Upgrading the disks, back by 9.', SinceUtc: new Date(Date.now() - 600000).toISOString(), By: 'admin', Mode: 'finish',
        Finishing: ['Sam on Living room TV: Pilot'], Refused: 4 };
    {
        // A viewer: a refused request shows the screen, which waits, then returns to the page it was on.
        const server = makeServer();
        server.admin = false;
        server.maint = Object.assign({}, maintOn, { UntilUtc: new Date(Date.now() + 3600000).toISOString() });
        server.refuse = true;
        const t = await open({ server, hash: '#/home' });
        await t.w.fetch('http://srv/Items?ParentId=1');
        await until(() => t.doc.getElementById('sciMaintenance') && /back by 9/.test(t.doc.getElementById('sciMaintenance').textContent));
        const screen = t.doc.getElementById('sciMaintenance');
        check('maintenance: a refused request shows the screen with the message', !!screen && /Jellyfin is down for maintenance/.test(screen.textContent) && /Upgrading the disks, back by 9\./.test(screen.textContent), screen && screen.textContent);
        check('maintenance: says until when, and that it carries on by itself', /Until about/.test(screen.textContent) && /carries on by itself/.test(screen.textContent));
        check('maintenance: a dialog, focused, over everything', screen.querySelector('[role="dialog"][aria-modal="true"]') === t.doc.activeElement);
        check('maintenance: jellyfin-web\'s spinner hidden while it shows', t.doc.documentElement.classList.contains('sciMaintaining'));
        check('maintenance: the page it was on is kept', t.w.sessionStorage.getItem('sci-maintenance-return') === '1 http://srv/web/index.html#/home');
        // jellyfin-web answers ParentalControl with its sign-in page underneath.
        t.w.history.replaceState(null, '', '#/login?serverid=x');
        await t.w.fetch('http://srv/Items?ParentId=2');
        check('maintenance: one screen however many refusals, the page kept stays', t.doc.querySelectorAll('#sciMaintenance').length === 1 && /#\/home$/.test(t.w.sessionStorage.getItem('sci-maintenance-return')));
        // That page focuses its first field as it opens; a menu of MUI's left open takes a focus outside it back.
        const field = t.doc.body.appendChild(t.doc.createElement('input'));
        let menu = 0;
        t.doc.addEventListener('focusin', () => {
            if (menu < 50) {
                menu++;
                field.focus();
            }
        });
        field.focus();
        check('maintenance: focus stays on the screen, not on the page under it', screen.contains(t.doc.activeElement) && menu === 0, t.doc.activeElement.outerHTML + ' ' + menu);
        field.remove();
        server.state = 'down';
        await wait(100);
        check('maintenance: a restart meanwhile: still waiting', !!t.doc.getElementById('sciMaintenance') && t.navigations.length === 0);
        server.state = 'up';
        server.maint = { On: false };
        await until(() => !t.doc.getElementById('sciMaintenance'));
        await wait(20);
        check('maintenance: over: the spinner is jellyfin-web\'s again', !t.doc.documentElement.classList.contains('sciMaintaining'));
        check('maintenance: over: back to the page it was on, loaded afresh', !t.doc.getElementById('sciMaintenance') && t.w.location.hash === '#/home' && t.navigations.length === 1 &&
            !t.w.sessionStorage.getItem('sci-maintenance-return'), t.w.location.hash + ' ' + t.navigations.length);
        check('maintenance: no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }
    {
        // Nothing asked while the page is hidden (a viewer's tab left on the screen would ask every 10 seconds for days).
        // Shown again, it looks at once, and only one look goes on however often it is shown.
        const server = makeServer();
        server.admin = false;
        server.maint = Object.assign({}, maintOn);
        server.refuse = true;
        const t = await open({ server, hash: '#/home', timing: { maintPoll: 150 } });
        await t.w.fetch('http://srv/Items?ParentId=1');
        await until(() => t.doc.getElementById('sciMaintenance') && /back by 9/.test(t.doc.getElementById('sciMaintenance').textContent));
        const looks = () => server.requests.filter(r => /ServerControlInterface\/Maintenance/.test(r.url) && r.method === 'GET').length;
        Object.defineProperty(t.doc, 'hidden', { configurable: true, get: () => true });
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        await wait(20); // a look already on its way answers
        const hiddenFrom = looks();
        await wait(500);
        const whileHidden = looks() - hiddenFrom;
        server.maint = Object.assign({}, maintOn, { Message: 'Nearly done.' });
        delete t.doc.hidden;
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        await until(() => /Nearly done/.test(t.doc.getElementById('sciMaintenance').textContent), 100);
        const shown = /Nearly done/.test(t.doc.getElementById('sciMaintenance').textContent);
        const shownFrom = looks();
        await wait(470);
        const afterShown = looks() - shownFrom;
        check('maintenance: nothing asked while the page is hidden', whileHidden === 0, whileHidden);
        check('maintenance: shown again, it looks at once, and one look goes on however often it is shown', shown && afterShown >= 2 && afterShown <= 4,
            shown + ' ' + afterShown);
        // A look still on its way when a newer one is sent, answering last: its older message isn't put back.
        Object.defineProperty(t.doc, 'hidden', { configurable: true, get: () => true });
        await wait(200); // the looks stop
        delete t.doc.hidden;
        server.maintGetDelay = 100;
        t.doc.dispatchEvent(new t.w.Event('visibilitychange')); // reads 'Nearly done.', answers in 100 ms
        server.maint = Object.assign({}, maintOn, { Message: 'Five more minutes.' });
        t.doc.dispatchEvent(new t.w.Event('visibilitychange')); // reads the newer message, answers at once
        await wait(125);
        const text = t.doc.getElementById('sciMaintenance').textContent;
        check('maintenance: a look answering after a newer one doesn\'t put back its older message', /Five more minutes/.test(text), text);
        server.maint = { On: false };
        await until(() => !t.doc.getElementById('sciMaintenance'), 1000);
        check('maintenance, hidden and shown: no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }
    {
        // The screen put up while the page is hidden (a background tab's refused request): its first look still goes, so
        // the administrator's message is there when it is shown; the next wait for it to be shown.
        const server = makeServer();
        server.admin = false;
        server.maint = Object.assign({}, maintOn);
        server.refuse = true;
        const t = await open({ server, hash: '#/home', timing: { maintPoll: 100 } });
        const looks = () => server.requests.filter(r => /ServerControlInterface\/Maintenance/.test(r.url) && r.method === 'GET').length;
        Object.defineProperty(t.doc, 'hidden', { configurable: true, get: () => true });
        await t.w.fetch('http://srv/Items?ParentId=1');
        const message = () => t.doc.querySelector('#sciMaintenance [data-part="message"]');
        await until(() => message() && message().textContent, 500);
        await wait(350);
        check('maintenance, the screen put up while hidden: the message there, one look, none more while hidden', !!message() &&
            message().textContent === maintOn.Message && looks() === 1, (message() && message().textContent) + ' / ' + looks());
        delete t.doc.hidden;
        server.maint = { On: false };
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        await until(() => !t.doc.getElementById('sciMaintenance'), 1000);
        check('maintenance, the screen put up while hidden: shown, it looks, and goes once it is over; no errors', !t.doc.getElementById('sciMaintenance') &&
            t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }
    {
        // The screen put up while hidden and shown at once: the look sent on showing fails (a blip as the device wakes), and
        // the first look answers after it. Its message still goes on the empty screen; it only goes no further.
        const server = makeServer();
        server.admin = false;
        server.maint = Object.assign({}, maintOn);
        server.refuse = true;
        const t = await open({ server, hash: '#/home', timing: { maintPoll: 400 } });
        Object.defineProperty(t.doc, 'hidden', { configurable: true, get: () => true });
        server.maintGetDelay = 80;
        await t.w.fetch('http://srv/Items?ParentId=1');
        await until(() => t.doc.getElementById('sciMaintenance'), 500);
        delete t.doc.hidden;
        server.maintGetFails = true;
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        await wait(150);
        const message = t.doc.querySelector('#sciMaintenance [data-part="message"]');
        check('maintenance: the look on showing failing, the first answering after it: its message still on the empty screen', !!message &&
            message.textContent === maintOn.Message && t.errors.length === 0, message && message.textContent);
        server.maint = { On: false };
        await until(() => !t.doc.getElementById('sciMaintenance'), 1500);
        await shut(t);
    }
    {
        // jellyfin-web's SDK sends with XMLHttpRequest; a refusal there shows the screen too. A 403 without the mark doesn't.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        const t = await open({ server, hash: '#/home' });
        server.refuse = 'plain';
        await t.w.fetch('http://srv/Items');
        await wait(30);
        check('maintenance: another 403 is not maintenance', !t.doc.getElementById('sciMaintenance'));
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('GET', 'http://srv/Users/u1/Items');
        xhr.send();
        Object.defineProperty(xhr, 'status', { value: 403 });
        xhr.getResponseHeader = name => (/x-sci-maintenance/i.test(name) ? '1' : null);
        xhr.dispatchEvent(new t.w.Event('load'));
        await until(() => t.doc.getElementById('sciMaintenance'));
        check('maintenance: an XMLHttpRequest refusal shows the screen', !!t.doc.getElementById('sciMaintenance'));
        t.click(t.doc.querySelector('#sciMaintenance [data-act="admin"]'));
        check('maintenance: Sign in as an administrator closes it and forgets the page', !t.doc.getElementById('sciMaintenance') && !t.w.sessionStorage.getItem('sci-maintenance-return'));
        const asked = server.requests.filter(r => /Maintenance/.test(r.url)).length;
        await wait(100);
        check('maintenance: closed, it stops asking', server.requests.filter(r => /Maintenance/.test(r.url)).length === asked);
        // Requests still on their way with the viewer's sign-in are refused too: the sign-in page (where jellyfin-web went
        // underneath) stays. Someone else's sign-in refused shows the screen again.
        t.w.location.hash = '#/login?serverid=x';
        server.refuse = true;
        await t.w.fetch('http://srv/Items?ParentId=3');
        await wait(30);
        const stays = !t.doc.getElementById('sciMaintenance');
        server.token = 'tok2';
        await t.w.fetch('http://srv/Items?ParentId=4');
        await until(() => t.doc.getElementById('sciMaintenance'), 500);
        check('maintenance: after Sign in as an administrator, refusals for the same sign-in leave the sign-in page alone; a new sign-in\'s show the screen',
            stays && !!t.doc.getElementById('sciMaintenance'), stays);
        await shut(t);
    }
    {
        // An older engine jellyfin-web still supports (webOS 3 TVs run Chrome 38): the script runs before jellyfin-web's
        // polyfills (12.4's src/lib/legacy/index.ts), so without URL's searchParams (Chrome 51), Object.assign (45),
        // Element.closest (41) and fetch (42). It loads with no error and adds no fetch; with jellyfin-web's fetch there
        // later (whatwg-fetch), a viewer's refusal shows the maintenance screen, which asks the server with it, and its
        // button works with no closest.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        const taken = [];
        const t = await open({ server, hash: '#/home', beforeScript: w => takeNewer(w, taken) });
        const loaded = !!t.w.ServerControlInterface && t.errors.length === 0 && !('fetch' in t.w);
        const [, , fetchWas] = taken.find(x => x[1] === 'fetch');
        Object.defineProperty(t.w, 'fetch', fetchWas); // jellyfin-web's, once its scripts have run
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('GET', 'http://srv/Users/u1/Items');
        xhr.send();
        Object.defineProperty(xhr, 'status', { value: 403 });
        xhr.getResponseHeader = name => (/x-sci-maintenance/i.test(name) ? '1' : null);
        xhr.dispatchEvent(new t.w.Event('load'));
        const screen = () => t.doc.getElementById('sciMaintenance');
        const shown = await until(() => screen() && /back by 9/.test(screen().textContent), 1000);
        if (screen()) {
            t.click(screen().querySelector('[data-act="admin"]'));
        }
        const closed = !screen();
        taken.forEach(([obj, key, desc]) => Object.defineProperty(obj, key, desc));
        check('old engine: loads with no error and adds no fetch; a refusal shows the maintenance screen, which asks with jellyfin-web\'s fetch, and its button works',
            loaded && shown && closed && t.errors.length === 0, [loaded, shown, closed, t.errors.join(' | ')].join(' '));
        // Its styles: an older engine drops a declaration it can't read whole, so the screen must not need inset (Chrome
        // 87), and each declaration with var() (49) or env() (69) comes after its plain form, which such an engine keeps.
        const css = t.doc.getElementById('sciStyle') ? t.doc.getElementById('sciStyle').textContent : '';
        const decls = css.split(/[;{}]/);
        const newer = /\b(?:var|env)\(/;
        const unplain = decls.filter((d, i) => newer.test(d) && !(i > 0 && !newer.test(decls[i - 1]) && decls[i - 1].split(':')[0] === d.split(':')[0]));
        check('old engine: the styles need no inset, and each declaration with var() or env() follows its plain form',
            css.length > 0 && !/[{;]inset:/.test(css) && unplain.length === 0, (/[{;]inset:/.test(css) ? 'inset; ' : '') + unplain.slice(0, 3).join(' | '));
        await shut(t);
    }
    {
        // ...and on the sign-in page, served while maintenance mode is on: the notice, asked for with jellyfin-web's fetch
        // once its scripts have run (here once the page has loaded, after the script would otherwise have started).
        const server = makeServer();
        server.maint = maintOn;
        const taken = [];
        const t = await open({ server, hash: '#/login', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1', beforeScript: w => {
            takeNewer(w, taken);
            const [, , fetchWas] = taken.find(x => x[1] === 'fetch');
            w.addEventListener('load', () => Object.defineProperty(w, 'fetch', fetchWas));
        } });
        await until(() => t.card());
        const said = t.card() ? t.card().textContent : 'no card';
        taken.forEach(([obj, key, desc]) => Object.defineProperty(obj, key, desc));
        check('old engine: the sign-in page\'s notice, asked for once jellyfin-web\'s fetch is there', /Down for maintenance/.test(said) && t.errors.length === 0,
            said + ' ' + t.errors.join(' | '));
        await shut(t);
    }
    {
        // Sign in as an administrator chosen, then back where it was, still signed in as the viewer (the Back button):
        // refusals there show the screen again, which carries on by itself when maintenance ends.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        const t = await open({ server, hash: '#/home' });
        server.refuse = true;
        await t.w.fetch('http://srv/Items');
        await until(() => t.doc.getElementById('sciMaintenance'));
        t.w.location.hash = '#/login?serverid=x';
        t.click(t.doc.querySelector('#sciMaintenance [data-act="admin"]'));
        t.w.location.hash = '#/home';
        await t.w.fetch('http://srv/Items?ParentId=3');
        await until(() => t.doc.getElementById('sciMaintenance'), 500);
        check('maintenance: Sign in as an administrator, then back on a page as the viewer: a refusal shows the screen again', !!t.doc.getElementById('sciMaintenance'));
        await shut(t);
    }
    {
        // A refusal jellyfin-web doesn't act on (its @jellyfin/sdk requests, such as the search page's): it stays on the
        // page. Sign in as an administrator goes to the sign-in page itself, where that sign-in's refusals leave it be.
        const server = makeServer();
        server.id = 'srv1\n'; // as a line end left in data/device.txt makes it
        server.admin = false;
        server.maint = maintOn;
        const t = await open({ server, hash: '#/search', query: 'v=0.1.0.0&replace=1&card=1&reload=1&s=srv1%0A' });
        server.refuse = true;
        await t.w.fetch('http://srv/Items?searchTerm=a');
        await until(() => t.doc.getElementById('sciMaintenance'));
        t.click(t.doc.querySelector('#sciMaintenance [data-act="admin"]'));
        await t.w.fetch('http://srv/Items?searchTerm=ab');
        await wait(30);
        check('maintenance: Sign in as an administrator from a page jellyfin-web stayed on: to the sign-in page, and the next refusal leaves it be',
            t.w.location.hash === '#/login?serverid=srv1%0A' && !t.doc.getElementById('sciMaintenance'), t.w.location.hash + ' ' + !!t.doc.getElementById('sciMaintenance'));
        await shut(t);
    }
    {
        // A browser never signed in: jellyfin-web's accessToken() is undefined there, not null as after signing out. A
        // viewer's sign-in refused for maintenance shows the screen all the same.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        server.token = undefined;
        const t = await open({ server, hash: '#/login?serverid=x' });
        server.refuse = true;
        await t.w.fetch('http://srv/Users/AuthenticateByName', { method: 'POST', body: '{"Username":"viewer","Pw":""}' });
        await until(() => t.doc.getElementById('sciMaintenance'), 500);
        check('maintenance: a browser never signed in (no token at all), a viewer\'s sign-in refused: the screen shows', !!t.doc.getElementById('sciMaintenance'));
        await shut(t);
    }
    {
        // The server back without this plugin (removed, or it failed to load), Jellyfin itself answering: the screen ends.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        server.refuse = true;
        const t = await open({ server, hash: '#/home' });
        await t.w.fetch('http://srv/Items?ParentId=1');
        await until(() => t.doc.getElementById('sciMaintenance'));
        server.noPlugin = true;
        await until(() => !t.doc.getElementById('sciMaintenance'), 1000);
        await wait(20);
        check('maintenance: the server back without the plugin: the screen ends, back to the page, loaded afresh', !t.doc.getElementById('sciMaintenance') && t.navigations.length === 1,
            t.navigations.length);
        await shut(t);
    }
    {
        // A refusal from another server jellyfin-web is connected to shows no screen (this page can't ask that server
        // whether maintenance is over, and would reload for ever); this server's own does, a relative address included.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        server.refuse = true;
        const t = await open({ server, hash: '#/home' });
        await t.w.fetch('http://other:8096/Items?ParentId=1');
        await wait(30);
        const none = !t.doc.getElementById('sciMaintenance');
        await t.w.fetch('/Items?ParentId=1');
        await until(() => t.doc.getElementById('sciMaintenance'), 500);
        check('maintenance: another server\'s refusal shows no screen; this server\'s does', none && !!t.doc.getElementById('sciMaintenance'), none);
        await shut(t);
    }
    {
        // A page with "login" further on in its address (a search for it) isn't the sign-in page: kept to return to.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        server.refuse = true;
        const t = await open({ server, hash: '#/search?query=login' });
        await t.w.fetch('http://srv/Items?searchTerm=login');
        await until(() => t.doc.getElementById('sciMaintenance'));
        check('maintenance: a page with "login" further on in its address isn\'t the sign-in page: it is kept to return to',
            t.w.sessionStorage.getItem('sci-maintenance-return') === '1 http://srv/web/index.html#/search?query=login', t.w.sessionStorage.getItem('sci-maintenance-return'));
        await shut(t);
    }
    {
        // The sign-in page, served while maintenance is on.
        const server = makeServer();
        server.maint = maintOn;
        const t = await open({ server, hash: '#/login', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1' });
        await until(() => t.card());
        check('sign-in page: says it is down for maintenance, and only administrators can sign in', !!t.card() && /Down for maintenance/.test(t.card().textContent) &&
            /back by 9/.test(t.card().textContent) && /Only administrators can sign in/.test(t.card().textContent) && t.card().hasAttribute('data-notice'), t.card() && t.card().textContent);
        t.click(t.card().querySelector('[data-sci="hide"]'));
        await wait(100);
        check('sign-in page: the notice can be hidden, and stays hidden', !t.card());
        await shut(t);
    }
    {
        // How often the notice asks whether maintenance is over, with the script's own wait.
        const server = makeServer();
        server.maint = maintOn;
        const t = await open({ server, ownWaits: true, hash: '#/login', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1' });
        await until(() => t.card());
        const first = server.requests.find(r => r.url.includes('/ServerControlInterface/Maintenance')).at;
        await wait(20500);
        const looks = waitsOf(server, '/ServerControlInterface/Maintenance', first);
        check('sign-in page: the notice asks every 10 s whether maintenance is over', looks.are(0, 10000, 10000), looks.said);
        await shut(t);
    }
    {
        // Left open until maintenance is over: the notice goes by itself. A look that fails meanwhile (a restart) keeps it.
        const server = makeServer();
        server.maint = maintOn;
        const t = await open({ server, hash: '#/login', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1' });
        await until(() => t.card());
        server.state = 'down';
        await wait(100);
        const through = !!t.card();
        server.maint = { On: false };
        server.state = 'up';
        await until(() => !t.card(), 1000);
        const asked = server.requests.length;
        await wait(100);
        check('sign-in page: the notice stays through a restart, goes once maintenance is over, and nothing more is asked', through && !t.card() && server.requests.length === asked,
            through + ' ' + !!t.card() + ' ' + (server.requests.length - asked));
        await shut(t);
    }
    {
        // A slow look's "on", come after a newer look's "off" (the tab hidden and shown again): it doesn't bring back the
        // notice, which nothing would then take away.
        const server = makeServer();
        server.maint = maintOn;
        const t = await open({ server, hash: '#/login', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1' });
        await until(() => t.card());
        server.maintGetDelay = 200;
        await until(() => !server.maintGetDelay); // the slow look is on its way
        const asked = server.requests.length;
        server.maint = { On: false };
        t.doc.dispatchEvent(new t.w.Event('visibilitychange'));
        await wait(300);
        check('sign-in page: an older look\'s answer doesn\'t bring the notice back', !t.card() && server.requests.length === asked + 1,
            (t.card() && t.card().textContent) + ' ' + (server.requests.length - asked));
        await shut(t);
    }
    {
        // A page kept from an earlier maintenance (the browser reloaded the tab once that was over) isn't gone back to
        // after the next one; one kept by this maintenance, the page loaded again during it, is. Refused on the sign-in page,
        // there is no other: it is gone back to all the same. Maintenance may just have been turned off and on again.
        const ends = [];
        for (const [kept, hash] of [['1', '#/movies'], ['2', '#/movies'], ['1', '#/login'], ['2', '#/login']]) {
            const server = makeServer();
            server.admin = false;
            server.maint = maintOn;
            server.mark = '2'; // each maintenance's own
            const t = await open({ server, hash, beforeScript: w => { w.sessionStorage.setItem('sci-maintenance-return', kept + ' http://srv/web/index.html#/earlier'); } });
            server.refuse = true;
            await t.w.fetch('http://srv/Items');
            await until(() => t.doc.getElementById('sciMaintenance'));
            server.maint = { On: false };
            await until(() => t.navigations.length, 1000);
            ends.push(t.w.location.hash);
            await shut(t);
        }
        check('maintenance: over: back to the page kept during it, not one kept in an earlier maintenance', ends.join() === '#/movies,#/earlier,#/earlier,#/earlier', ends.join());
    }
    {
        // The maintenance screen's look, stopped after its headers: given up on, and the next one ends it.
        const server = makeServer();
        server.admin = false;
        server.maint = maintOn;
        server.refuse = true;
        const t = await open({ server, hash: '#/home', timing: { answerIn: 60 } });
        await t.w.fetch('http://srv/Items');
        await until(() => t.doc.getElementById('sciMaintenance'));
        server.bodySilent = true;
        await wait(100);
        server.bodySilent = false;
        server.maint = { On: false };
        await until(() => !t.doc.getElementById('sciMaintenance'), 1000);
        check('maintenance: an answer whose body never comes: given up on, and the next look ends it', !t.doc.getElementById('sciMaintenance'));
        await shut(t);
    }
    {
        // Signed in to another server (multiserver), under a path of this one's address or elsewhere: its refusal isn't this
        // server's, and this server's own (a song of its still playing reports to it) covers nothing of the other's page.
        for (const [address, url] of [['http://srv/b', 'http://srv/b/Items'], ['http://srv/b', 'http://srv/Items'], ['http://other', 'http://srv/Items']]) {
            const server = makeServer();
            server.id = 'srv2';
            server.address = address;
            server.admin = false;
            server.refuse = true;
            const t = await open({ server, hash: '#/home' });
            await t.w.fetch(url);
            await wait(60);
            check('maintenance: signed in to another server, at ' + address + ', ' + url + ' refused: no screen, nothing asked here, no reload',
                !t.doc.getElementById('sciMaintenance') && !server.requests.some(r => /ServerControlInterface\/Maintenance/.test(r.url)) && t.navigations.length === 0, t.navigations.length);
            await shut(t);
        }
    }
    {
        // Back from another server to this one in the same page: jellyfin-web opens this one's connection while its client
        // is still the other's (12.4's src/lib/jellyfin-apiclient/connectionManager.js:612). It is watched all the same;
        // the other server's own, at an address beginning with this one's, isn't.
        const server = makeServer();
        server.id = 'srv2';
        server.address = 'http://srv/b';
        const t = await open({ server });
        const [own, other] = ['ws://srv/socket', 'ws://srv/b/socket'].map(url => new t.w.WebSocket(url));
        server.id = 'srv1';
        server.address = 'http://srv';
        server.token = 'tok2';
        t.w.location.hash = '#/dashboard/plugins';
        await until(() => t.w.ServerControlInterface.state().admin === true);
        announce(t, 'ServerRestarting', other);
        const others = !!t.w.ServerControlInterface.state().mon;
        announce(t, 'ServerRestarting', own);
        check('restart: this server\'s connection, opened while the page was still signed in to another: followed; the other\'s isn\'t', !others && !!t.w.ServerControlInterface.state().mon, String(others));
        await shut(t);
    }
    {
        // The server back without the plugin: nothing refuses a sign-in any more, so the notice goes.
        const server = makeServer();
        server.maint = maintOn;
        const t = await open({ server, hash: '#/login', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1' });
        await until(() => t.card());
        server.noPlugin = true;
        await until(() => !t.card(), 1000);
        check('sign-in page: the server back without the plugin: the notice goes', !t.card(), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // Signed in, the page loaded while jellyfin-web has no ApiClient yet, on the sign-in page's address or another: no
        // notice. Signed out and sent to the sign-in page after the load: the notice.
        const seen = [];
        for (const hash of ['#/login', '#/home']) {
            const server = makeServer();
            server.maint = maintOn;
            server.admin = false;
            let real;
            const t = await open({ server, hash, query: 'v=1&replace=1&card=1&reload=1&m=1', beforeScript: w => {
                real = w.ApiClient;
                w.ApiClient = undefined;
                w.setTimeout(() => { w.ApiClient = real; }, 150);
            } });
            seen.push(!!t.card() || t.doc.querySelectorAll('[data-notice]').length > 0);
            await wait(200);
            seen.push(!!t.card());
            await shut(t);
        }
        const server = makeServer();
        server.maint = maintOn;
        const t = await open({ server, hash: '#/home', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1' });
        const home = !!t.card();
        t.w.location.hash = '#/login?serverid=x';
        await until(() => t.card(), 1000);
        check('sign-in page: the notice only there and only to someone signed out, also when sent there after the load', !seen.some(Boolean) && !home && !!t.card(),
            seen.join() + ' ' + home + ' ' + !!t.card());
        await shut(t);
    }
    {
        const server = makeServer();
        server.maint = maintOn;
        const t = await open({ server, hash: '#/login', noToken: true });
        await wait(60);
        check('sign-in page: without m=1, nothing asked, nothing shown', !t.card() && !server.requests.some(r => /Maintenance/.test(r.url)));
        await shut(t);
    }
    {
        // An administrator: the corner card says it is on, with Turn off.
        const server = makeServer();
        server.maint = Object.assign({}, maintOn);
        const t = await open({ server });
        await until(() => t.card());
        const text = t.card().textContent;
        check('admin: the corner says maintenance mode is on, since when and by whom', /Maintenance mode is on/.test(text) && /Only administrators can use Jellyfin/.test(text) && /Since .*by admin/.test(text), text);
        check('admin: names who is finishing', /Finishing: Sam on Living room TV: Pilot/.test(text));
        check('admin: no screen for an administrator', !t.doc.getElementById('sciMaintenance'));
        server.plan = { Mode: 'idle', By: 'admin' };
        await t.w.ServerControlInterface.refresh();
        check('admin: with a scheduled restart too, both, the second spaced', /Maintenance mode is on/.test(t.card().textContent) && /Restart scheduled/.test(t.card().textContent) &&
            t.card().querySelectorAll('.sciHead').length === 2 && t.card().querySelectorAll('.sciHead')[1].classList.contains('sciSecond'));
        t.click(t.card().querySelector('#restart, [data-sci="planNow"]'));
        await until(() => t.dialog() && !/Checking what is happening/.test(t.dialog().textContent));
        check('admin: the Restart dialog says maintenance stays on through it', /Maintenance mode stays on through the restart/.test(t.dialog().textContent));
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        server.plan = null;
        await t.w.ServerControlInterface.refresh();
        t.click(t.card().querySelector('[data-sci="maintOff"]'));
        await until(() => !t.card());
        check('admin: Turn off asks the server, and the card goes', server.requests.some(r => r.method === 'DELETE' && /Maintenance/.test(r.url)) && !t.card());
        server.maint = Object.assign({}, maintOn);
        server.refuse = true;
        await t.w.fetch('http://srv/Items');
        await wait(30);
        check('admin: a refusal marked for maintenance shows an administrator no screen', !t.doc.getElementById('sciMaintenance'));
        check('admin: no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }

    // ---------------- the card
    {
        // Screen readers: the card is a live region, rewritten only when what it says changes; the clock ticks on its own,
        // not read.
        const t = await open();
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        t.server.state = 'down';
        await until(() => t.card() && /offline/.test(t.card().querySelector('b').textContent));
        const spoken = () => {
            const c = t.card().cloneNode(true);
            c.querySelectorAll('[aria-hidden="true"]').forEach(e => e.remove());
            return c.textContent;
        };
        const heading = t.card().querySelector('b');
        const said = spoken();
        const clockWas = t.card().querySelector('.sciTime').textContent;
        await until(() => t.card().querySelector('.sciTime').textContent !== clockWas, 2500);
        check('card: a tick that only moves the clock leaves what a screen reader reads as it was (nothing rewritten)',
            t.card().querySelector('.sciTime').textContent !== clockWas && spoken() === said && t.card().querySelector('b') === heading &&
            t.card().getAttribute('aria-live') === 'polite', clockWas + ' ' + said + ' / ' + spoken());
        await shut(t);
    }
    {
        // The reload's countdown: its seconds move on their own, not read; what a screen reader reads stays as it was.
        const t = await open({ timing: { reloadIn: 2500 } });
        announce(t);
        await until(() => t.card());
        t.server.state = 'down';
        await wait(60);
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => t.card() && t.card().querySelector('[data-sci="stay"]'), 1000);
        const said = spokenOf(t.card());
        const heading = t.card().querySelector('b');
        const shown = t.card().textContent;
        await until(() => t.card().textContent !== shown, 1500);
        check('card: the reload\'s seconds move on, rewriting nothing a screen reader reads',
            /Reloading the page in \d s/.test(t.card().textContent) && t.card().textContent !== shown && spokenOf(t.card()) === said && t.card().querySelector('b') === heading,
            shown + ' / ' + t.card().textContent);
        t.click(t.card().querySelector('[data-sci="stay"]'));
        await shut(t);
    }
    {
        // × during the reload's countdown, maintenance mode on: the card under it shows, and stays as it is (the
        // countdown's clock, armed before, doesn't take it away and draw it again a second later).
        const server = makeServer();
        server.maint = Object.assign({}, maintOn);
        const t = await open({ server, timing: { reloadIn: 2500 } });
        await until(() => t.card() && /Maintenance mode is on/.test(t.card().textContent));
        announce(t);
        await until(() => t.card() && /restarting/.test(t.card().textContent));
        server.state = 'down';
        await wait(60);
        server.boot = 'boot-2';
        server.state = 'up';
        await until(() => t.card() && t.card().querySelector('[data-sci="stay"]'), 1000);
        t.click(t.card().querySelector('[data-sci="hide"]'));
        const drawn = t.card();
        await wait(1200);
        check('card: × during the reload\'s countdown: the card under it shows, and isn\'t taken away and drawn again',
            !!drawn && /Maintenance mode is on/.test(drawn.textContent) && t.card() === drawn && t.navigations.length === 0,
            (drawn && drawn.textContent) + ' / same: ' + (t.card() === drawn));
        await shut(t);
    }
    {
        // Maintenance mode on since another day, and turning off on another: the card names each day, with its date (it
        // can run for over a week, and end 7 days ahead: MaintenanceRules.LongestUntil).
        const server = makeServer();
        const from = new Date(Date.now() - 10 * 86400000);
        const to = new Date(Date.now() + 7 * 86400000 - 3600000);
        server.maint = Object.assign({}, maintOn, { SinceUtc: from.toISOString(), UntilUtc: to.toISOString() });
        const t = await open({ server });
        await until(() => t.card() && /Maintenance mode is on/.test(t.card().textContent));
        const day = d => d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
        check('card: maintenance on since 10 days ago, turning off in 7: the card names each day and date',
            new RegExp('Since [^,]+ on ' + day(from) + ', by admin\\. Turns off by itself at .+ on ' + day(to) + '\\.').test(t.card().textContent), t.card().textContent);
        await shut(t);
    }
    {
        // The tab's title is the page's own again once a restart ends otherwise than with the report.
        const t = await open();
        const ws = new t.w.WebSocket('ws://srv/socket');
        t.server.state = 'down';
        ws.dispatchEvent(new t.w.Event('close'));
        await until(() => /↻ Offline/.test(t.doc.title));
        const followed = /↻ Offline \d+:\d\d · Jellyfin/.test(t.doc.title);
        t.server.state = 'up';
        await until(() => t.card() && /Connected again/.test(t.card().textContent));
        check('card: connected again: the tab has the page\'s own title back', followed && t.doc.title === 'Dashboard', t.doc.title);
        await shut(t);
    }
    {
        // A restart card hidden: once that restart is over, the maintenance card under it shows again.
        const server = makeServer();
        server.maint = Object.assign({}, maintOn);
        const t = await open({ server, query: 'v=1&replace=1&card=1&reload=0' });
        await until(() => t.card() && /Maintenance mode is on/.test(t.card().textContent));
        new t.w.WebSocket('ws://srv/socket').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await until(() => t.card() && /restarting/.test(t.card().textContent));
        t.click(t.card().querySelector('[data-sci="hide"]'));
        const hidden = !t.card();
        server.state = 'down';
        await wait(60);
        server.boot = 'boot-2';
        server.waiting = [];
        server.state = 'up';
        await until(() => t.w.ServerControlInterface.state().mon === null, 2000);
        await until(() => t.card(), 300);
        check('card: a restart card hidden, once that restart is over the maintenance card shows again', hidden && !!t.card() && /Maintenance mode is on/.test(t.card().textContent),
            hidden + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // Reloaded after the card's reload, maintenance mode on, the health alerts off (no look every few minutes): once
        // the report goes, the maintenance card shows, from the /Status asked for as the page loaded, under the report.
        // jellyfin-web signs in after the script has started, as in a browser, where it runs before jellyfin-web's.
        const server = makeServer();
        server.maint = Object.assign({}, maintOn);
        server.token = null;
        setTimeout(() => { server.token = 'tok'; }, 100);
        const t = await open({ server, timing: { reportFor: 1500 }, session: { kind: 'restart', startedAt: Date.now() - 30000, phase: 'report', seconds: 21, failed: [], stillWaiting: [] } });
        const report = !!t.card() && /Jellyfin is back/.test(t.card().textContent);
        await until(() => t.card() && /Maintenance mode is on/.test(t.card().textContent), 2500);
        check('card: after the reload\'s report, the maintenance card shows', report && !!t.card() && /Maintenance mode is on/.test(t.card().textContent),
            report + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // The report's Done with the maintenance card under it: that card is drawn in a new element, and focus goes onto
        // it, not to the top of the page.
        const server = makeServer();
        server.maint = Object.assign({}, maintOn);
        server.token = null;
        setTimeout(() => { server.token = 'tok'; }, 100);
        const t = await open({ server, timing: { reportFor: 6000 }, session: { kind: 'restart', startedAt: Date.now() - 30000, phase: 'report', seconds: 21, failed: [], stillWaiting: [] } });
        await until(() => statusReads(server) > 0, 1000);
        await wait(50);
        const done = t.card() && t.card().querySelector('[data-sci="done"]');
        done.focus();
        t.click(done);
        check('focus: the report\'s Done, the maintenance card under it: on that card, drawn anew', !!t.card() && /Maintenance mode is on/.test(t.card().textContent) &&
            t.doc.activeElement === t.card(), t.doc.activeElement && t.doc.activeElement.outerHTML.slice(0, 60));
        await shut(t);
    }
    {
        // The sign-in page's notice hidden, then an administrator signs in: the dashboard's maintenance card shows.
        const server = makeServer();
        server.maint = Object.assign({}, maintOn);
        const t = await open({ server, hash: '#/login', noToken: true, query: 'v=1&replace=1&card=1&reload=1&m=1' });
        await until(() => t.card());
        t.click(t.card().querySelector('[data-sci="hide"]'));
        const gone = !t.card();
        server.token = 'tok';
        t.w.location.hash = '#/dashboard';
        await until(() => t.card(), 1000);
        check('card: the sign-in page\'s notice hidden, an administrator signing in still gets the maintenance card', gone && !!t.card() && /Maintenance mode is on/.test(t.card().textContent),
            gone + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // Cancel restart and Turn off whose answer was lost: done all the same, so the card goes; not done, it says so.
        for (const [what, state] of [['cancelPlan', { plan: { Mode: 'idle', By: 'admin' } }], ['maintOff', { maint: Object.assign({}, maintOn) }]]) {
            const server = Object.assign(makeServer(), state);
            const t = await open({ server });
            await until(() => t.card() && t.card().querySelector('[data-sci="' + what + '"]'));
            server.lostDelete = true;
            t.click(t.card().querySelector('[data-sci="' + what + '"]'));
            await until(() => !t.card(), 500);
            check('card: ' + what + ', only its answer lost: the server is asked, and the card goes', !t.card(), t.card() && t.card().textContent);
            await shut(t);
        }
        const server = makeServer();
        server.maint = Object.assign({}, maintOn);
        const t = await open({ server });
        await until(() => t.card() && t.card().querySelector('[data-sci="maintOff"]'));
        server.state = 'down';
        t.click(t.card().querySelector('[data-sci="maintOff"]'));
        await wait(50);
        const b = t.card() && t.card().querySelector('[data-sci="maintOff"]');
        check('card: Turn off with the server not answering: the button says it didn\'t, and can be tried again', !!b && !b.disabled && /Didn't turn off/.test(b.textContent), b && b.textContent);
        await shut(t);
    }
    {
        // A scheduled restart whose time passed without it (the server slept): said in the plan's place, the health alerts
        // off too, until it is dismissed.
        const server = makeServer();
        const at = Date.now() - 36e5;
        const missedPlan = () => ({ Mode: 'at', By: 'admin', AtUtc: new Date(at).toISOString(), Missed: true });
        server.plan = missedPlan();
        const t = await open({ server });
        await until(() => t.card() && t.card().querySelector('[data-sci="dropMissed"]'));
        const words = t.card() ? t.card().textContent : '';
        const hour = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        check('card: a missed restart: says so, with its time, and offers Dismiss and Restart…', words.includes('Scheduled restart missed') && words.includes('Jellyfin didn\'t restart at ' + hour) &&
            /asleep then, or its clock was changed\.Asked by admin\.DismissRestart…$/.test(words) && !/Restart scheduled|Cancel restart/.test(words), words);
        t.click(t.card().querySelector('[data-sci="planNow"]'));
        await until(() => t.dialog() && /Nobody is watching/.test(t.dialog().textContent), 500);
        check('dialog: a missed restart isn\'t said to be scheduled', !!t.dialog() && !/Already scheduled/.test(t.dialog().textContent), t.dialog() && t.dialog().textContent.slice(0, 300));
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        server.cancelStatus = 403;
        t.click(t.card().querySelector('[data-sci="dropMissed"]'));
        await wait(50);
        check('card: Dismiss refused: it says so, and stays', /Didn't dismiss\. Try again/.test(t.card().textContent) && /Scheduled restart missed/.test(t.card().textContent), t.card().textContent);
        server.cancelStatus = 0;
        server.plan = { Mode: 'idle', By: 'Sam' }; // another administrator's, planned since this card was drawn
        t.click(t.card().querySelector('[data-sci="dropMissed"]'));
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent), 500);
        check('card: Dismiss with another restart planned meanwhile: that one stays, and is shown', !!server.plan && !!t.card() && /Restart scheduled/.test(t.card().textContent) && /Asked by Sam/.test(t.card().textContent), t.card() && t.card().textContent);
        // Dismiss pressed on the card after the dialog planned another, the look that redraws the card still out.
        server.plan = missedPlan();
        await t.w.ServerControlInterface.refresh();
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && /Nobody is watching/.test(t.dialog().textContent), 500);
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        server.statusDelay = 200;
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => !t.dialog() && server.plan && !server.plan.Missed, 500);
        const stale = t.card().querySelector('[data-sci="dropMissed"]');
        if (stale) { t.click(stale); }
        await wait(700); // its look on the 404, and the one after "Didn't dismiss"
        check('card: Dismiss pressed on the card from before a restart was planned: that restart stays', !!stale && !!server.plan && /Restart scheduled/.test(t.card() ? t.card().textContent : ''), (t.card() ? t.card().textContent : 'no card') + ' / ' + JSON.stringify(server.plan));
        server.statusDelay = 0;
        server.plan = missedPlan();
        await t.w.ServerControlInterface.refresh();
        t.click(t.card().querySelector('[data-sci="dropMissed"]'));
        await until(() => !t.card(), 500);
        check('card: Dismiss: gone, on the server too', !t.card() && !server.plan, t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // Cancel restart on a card from before another administrator's plan took the place of the one it shows: the new one
        // stays, and is shown. Shown, its own Cancel restart cancels it. Two alike but for their ids: told apart all the same.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        const said = () => (t.card() ? t.card().textContent : 'no card');
        const cancel = () => t.card() && t.card().querySelector('[data-sci="cancelPlan"]');
        await until(cancel);
        server.plan = { Mode: 'countdown', By: 'Sam', AtUtc: new Date(Date.now() + 36e5).toISOString() };
        t.click(cancel());
        await until(() => t.card() && /Asked by Sam/.test(t.card().textContent), 500);
        check('card: Cancel restart with another restart planned meanwhile: that one stays, and is shown', !!server.plan && /Restart scheduled/.test(said()) && /Asked by Sam/.test(said()) &&
            !/Didn't cancel/.test(said()), said() + ' / ' + JSON.stringify(server.plan));
        server.plan = Object.assign({}, server.plan);
        await t.w.ServerControlInterface.refresh();
        t.click(cancel());
        await until(() => !t.card(), 500);
        check('card: ...and cancelled once it is the one shown', !t.card() && !server.plan, said());
        await shut(t);
    }
    {
        // Cancel restart as Jellyfin restarts or stops (409): the plan is gone too, so its card goes. Which of the two it is
        // isn't guessed: Jellyfin says it in a moment.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card() && t.card().querySelector('[data-sci="cancelPlan"]'));
        server.cancelStatus = 409;
        server.plan = null;
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await until(() => !t.card(), 500);
        const gone = !t.card() && !t.w.ServerControlInterface.state().status.Plan;
        announce(t, 'ServerShuttingDown');
        check('card: Cancel restart with a stop under way (409): the plan goes, and what Jellyfin then says is followed', gone && !!t.card() && /shutting down/i.test(t.card().textContent),
            gone + ' / ' + (t.card() ? t.card().textContent : 'no card'));
        await shut(t);
    }
    {
        // ...and with the restart card off, nothing follows it: Jellyfin's own toast says it wasn't cancelled.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1' });
        const toasts = [];
        t.w.Dashboard = { alert: words => toasts.push(words) };
        await until(() => t.card() && t.card().querySelector('[data-sci="cancelPlan"]'));
        server.cancelStatus = 409;
        server.plan = null;
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await until(() => !t.card(), 500);
        check('card: ...with the restart card off, a toast says so', !t.card() && toasts.join() === 'Jellyfin is already restarting or shutting down.', toasts.join() || 'nothing said');
        delete t.w.Dashboard;
        await shut(t);
    }
    {
        // Cancel restart refused by the server: the plan stays, and the button says so and can be tried again. So with a
        // proxy's 404, Jellyfin's route gone for a moment. One already gone counts as cancelled.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        server.cancelStatus = 403;
        const t = await open({ server });
        await until(() => t.card() && t.card().querySelector('[data-sci="cancelPlan"]'));
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await wait(50);
        const b = t.card() && t.card().querySelector('[data-sci="cancelPlan"]');
        check('card: Cancel restart refused: the plan stays, the button says it didn\'t cancel and can be tried again',
            !!b && !b.disabled && /Didn't cancel/.test(b.textContent) && /Restart scheduled/.test(t.card().textContent) && !!t.w.ServerControlInterface.state().status.Plan,
            t.card() && t.card().textContent);
        // The 30 s look at the server, the plan as it was: nothing rewritten (read again, the button's words undone).
        await t.w.ServerControlInterface.refresh();
        const kept = t.card() && t.card().querySelector('[data-sci="cancelPlan"]');
        check('card: ...and a look at the server with the plan unchanged rewrites nothing: the button still says it didn\'t cancel',
            kept === b && /Didn't cancel/.test(kept.textContent), kept && kept.textContent);
        server.state = 'proxy404';
        t.click(b);
        await wait(50);
        server.state = 'up';
        check('card: ...and a proxy\'s 404 to it isn\'t a plan gone: it stays', !!t.card() && /Restart scheduled/.test(t.card().textContent) && /Didn't cancel/.test(t.card().textContent) && !!t.w.ServerControlInterface.state().status.Plan,
            t.card() && t.card().textContent);
        server.cancelStatus = 404; // ...for that request alone
        t.click(b);
        await wait(50);
        check('card: ...nor when only the cancel met it: it stays', !!t.card() && /Didn't cancel/.test(t.card().textContent) && !!t.w.ServerControlInterface.state().status.Plan, t.card() && t.card().textContent);
        server.cancelStatus = 0;
        server.plan = null; // cancelled elsewhere meanwhile
        const held = t.w.ServerControlInterface.state().status;
        if (b) {
            t.click(b);
        }
        await until(() => !t.card());
        check('card: ...and a plan already gone counts as cancelled', !t.card() && !t.w.ServerControlInterface.state().status.Plan);
        check('card: ...in a status of its own: one taken before the cancel still holds the plan', !!held.Plan);
        await shut(t);
    }
    {
        // An older /Status answer doesn't undo a newer state (the look every 30 s, a page's and the alerts' can overlap):
        // one sent before another that has answered, or before a plan was cancelled or maintenance mode turned off here.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent));
        const slowLook = () => {
            server.statusDelay = 150;
            const out = t.w.ServerControlInterface.refresh();
            server.statusDelay = 0;
            return out;
        };
        let out = slowLook(); // answers last, with the plan the server had then
        server.plan = null;
        await t.w.ServerControlInterface.refresh();
        await out;
        check('card: an older /Status answer, sent before another that has answered, is ignored', !t.card(), t.card() && t.card().textContent);
        server.plan = { Mode: 'idle', By: 'admin' };
        await t.w.ServerControlInterface.refresh();
        out = slowLook();
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await until(() => !t.card());
        await out;
        check('card: ...and so is one sent before Cancel restart succeeded: the plan doesn\'t come back', !t.card(), t.card() && t.card().textContent);
        server.maint = Object.assign({}, maintOn);
        await t.w.ServerControlInterface.refresh();
        out = slowLook();
        t.click(t.card().querySelector('[data-sci="maintOff"]'));
        await until(() => !t.card());
        await out;
        check('card: ...and one sent before Turn off succeeded: maintenance mode doesn\'t come back', !t.card(), t.card() && t.card().textContent);
        // One sent after the change was, but read by the server before it (it takes requests in any order): not kept either.
        server.plan = { Mode: 'idle', By: 'admin' };
        await t.w.ServerControlInterface.refresh();
        server.deleteDelay = 60;
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        out = slowLook(); // read now, with the plan, and answered after the cancel
        await out;
        await wait(30);
        check('card: ...and so is one sent after Cancel restart but read before it: the plan doesn\'t come back', !t.card(), t.card() && t.card().textContent);
        server.maint = Object.assign({}, maintOn);
        await t.w.ServerControlInterface.refresh();
        t.click(t.card().querySelector('[data-sci="maintOff"]'));
        out = slowLook();
        await out;
        await wait(30);
        check('card: ...or after Turn off: maintenance mode doesn\'t come back', !t.card(), t.card() && t.card().textContent);
        server.deleteDelay = 0;
        server.maint = Object.assign({}, maintOn);
        await t.w.ServerControlInterface.refresh();
        t.click(t.card().querySelector('[data-sci="maintOff"]'));
        server.plan = { Mode: 'idle', By: 'another admin' };
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent), 1000);
        check('card: ...but the look sent once Turn off was answered is kept: another administrator\'s new plan shows, maintenance mode off',
            !!t.card() && /Restart scheduled/.test(t.card().textContent) && !/Maintenance mode is on/.test(t.card().textContent), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // The settings page hears (sci-status on window) when the plan or maintenance mode this script knows of changes:
        // a status read, a plan made or cancelled from the dialog or the card, maintenance turned off from the card. Only
        // then: a page that refreshes on it can't go round.
        const server = makeServer();
        const t = await open({ server });
        let heard = 0;
        t.w.addEventListener('sci-status', () => { heard++; });
        const heardAt = [];
        await t.w.ServerControlInterface.refresh();
        heardAt.push(heard);
        server.plan = { Mode: 'idle', By: 'admin' };
        await t.w.ServerControlInterface.refresh();
        heardAt.push(heard);
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await until(() => !t.card());
        heardAt.push(heard);
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        heardAt.push(heard);
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent));
        heardAt.push(heard);
        server.plan = null;
        server.maint = Object.assign({}, maintOn);
        await t.w.ServerControlInterface.refresh();
        t.click(t.card().querySelector('[data-sci="maintOff"]'));
        await until(() => !t.card());
        heardAt.push(heard);
        check('card: sci-status on window when the plan or maintenance mode it knows changes, and only then',
            heardAt.join() === '0,1,2,2,3,5', heardAt.join());
        await shut(t);
    }

    // The health alerts: what the server's check every few minutes found, on administrators' dashboard pages until
    // dismissed on this device.
    // The alerts dismissed on this device for a server, as the server names them.
    const seenOn = (t, server = 'srv1') => Object.keys(JSON.parse(t.w.localStorage.getItem('sci-prefs') || '{}').alertsSeen || {})
        .filter(k => k.startsWith(server + '|')).map(k => k.slice(server.length + 1));
    {
        const server = makeServer();
        const disk = { Key: 'disk:media:Error', Problem: true, Text: 'Low disk: /media has 2 GB left.' };
        const folder = { Key: 'missing:Movies:/media/movies', Problem: true, Text: 'Movies: /media/movies is missing.' };
        const task = { Key: 'task:Scan:1', Problem: false, Text: 'Scan media library failed at 03:00.' };
        server.alerts = [disk, folder, task];
        const t = await open({ server, timing: { forgetAfter: 400 } });
        const seen = () => seenOn(t).join();
        await until(() => t.card() && /Server health/.test(t.card().textContent));
        const texts = () => Array.from(t.card().querySelectorAll('.sciDetail p')).map(p => p.textContent);
        check('alerts: the card on a dashboard page, with what is wrong',
            t.card().querySelector('b').textContent === 'Server health: 2 problems and 1 thing to look at' && texts().join('|') ===
            [disk.Text, folder.Text, task.Text].join('|') && !!t.card().querySelector('.sciDot.sciBad'), t.card().textContent);
        server.alerts = [disk, folder, task, { Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        await t.w.ServerControlInterface.refresh();
        check('alerts: three, then how many more', texts().length === 4 && texts()[3] === 'And 1 more on the Server health page.', texts().join('|'));
        t.click(t.card().querySelector('[data-sci="alertsSeen"]'));
        check('alerts: Dismiss hides those shown; the rest come up', !!t.card() && texts().join('|') === 'FFmpeg is missing.', t.card() ? texts().join('|') : 'no card');
        t.w.localStorage.removeItem('sci-prefs');
        server.alerts = [task];
        await t.w.ServerControlInterface.refresh();
        check('alerts: only things to look at: no red dot', /Server health: 1 thing to look at$/.test(t.card().querySelector('b').textContent) &&
            !t.card().querySelector('.sciBad') && !!t.card().querySelector('.sciDot'), t.card().innerHTML);
        server.alerts = [disk, task];
        await t.w.ServerControlInterface.refresh();
        t.click(t.card().querySelector('[data-sci="alertsSeen"]'));
        check('alerts: Dismiss hides them, kept on this device', !t.card() && seen() === 'disk:media:Error,task:Scan:1', seen());
        await t.w.ServerControlInterface.refresh();
        check('alerts: dismissed: not back on the next look', !t.card());
        server.alerts = [disk, task, folder];
        await t.w.ServerControlInterface.refresh();
        check('alerts: a new one shows alone', !!t.card() && texts().join('|') === folder.Text, t.card() && t.card().textContent);
        server.alerts = null;
        await t.w.ServerControlInterface.refresh();
        check('alerts: none from the server (restarted, before its first check): what was dismissed is kept', seen() === 'disk:media:Error,task:Scan:1' && !t.card(), seen());
        // A list without it for a while (a disk on its limit, a check that couldn't reach a share): still dismissed; gone
        // longer than forgetAfter (a day), it is forgotten, and shows again when it comes back.
        server.alerts = [task, folder];
        await t.w.ServerControlInterface.refresh();
        server.alerts = [disk, task, folder];
        await t.w.ServerControlInterface.refresh();
        check('alerts: one the server leaves out for a while stays dismissed', seen() === 'disk:media:Error,task:Scan:1' && texts().join('|') === folder.Text,
            seen() + ' / ' + texts().join('|'));
        server.alerts = [task, folder];
        for (let i = 0; i < 6; i++) { // looked at all along: the task kept, the disk gone longer than forgetAfter
            await t.w.ServerControlInterface.refresh();
            await wait(90);
        }
        await t.w.ServerControlInterface.refresh();
        check('alerts: one the server hasn\'t sent for a day is forgotten', seen() === 'task:Scan:1', seen());
        server.alerts = [disk, task, folder];
        await t.w.ServerControlInterface.refresh();
        check('alerts: and shows again when it comes back', texts().join('|') === [disk.Text, folder.Text].join('|'), texts().join('|'));
        // Dismissed, then a day without a look here (it may have gone and come back meanwhile): shown again.
        t.click(t.card().querySelector('[data-sci="alertsSeen"]'));
        await wait(450);
        await t.w.ServerControlInterface.refresh();
        check('alerts: after a day without a look here, shown again', !!t.card() && texts().join('|') === [disk.Text, task.Text, folder.Text].join('|'),
            t.card() ? texts().join('|') : 'no card');
        t.click(t.card().querySelector('[data-sci="alertsOpen"]'));
        await until(() => !t.card());
        check('alerts: Open Server health goes to it, which shows them itself', t.w.location.hash === '#/configurationpage?name=ServerControlHealth' &&
            !t.card(), t.w.location.hash);
        t.w.location.hash = '#/home';
        await wait(60);
        check('alerts: not off the dashboard\'s pages', !t.card());
        t.w.location.hash = '#/dashboard';
        await until(() => t.card() && /Server health/.test(t.card().textContent));
        server.plan = { Mode: 'idle', By: 'admin' };
        await t.w.ServerControlInterface.refresh();
        const heads = Array.from(t.card().querySelectorAll('.sciHead b')).map(b => b.textContent);
        check('alerts: below a scheduled restart', heads.length === 2 && heads[0] === 'Restart scheduled' && /^Server health/.test(heads[1]) &&
            !!t.card().querySelectorAll('.sciHead')[1].classList.contains('sciSecond'), heads.join('|'));
        await shut(t);
    }
    {
        // Back on a dashboard page after a while away: no card drawn from the /Status this tab saw before it left (a plan
        // cancelled elsewhere meanwhile would show, and stay while the look fails), only from the server's answer.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent));
        t.w.location.hash = '#/home';
        await wait(60);
        const away = !t.card();
        server.plan = null;
        server.statusFails = 1;
        t.w.location.hash = '#/dashboard';
        await until(() => server.statusFails === 0, 1000);
        await wait(30);
        check('card: back on the dashboard, nothing drawn from the /Status from before it left (a plan cancelled meanwhile), its look failing',
            away && server.statusFails === 0 && !t.card(), away + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // Dismissed before this page load: still dismissed once a dashboard page's /Status comes, not forgotten on a page
        // before it (jellyfin-web opens on its home page or a route of its own before the dashboard).
        const server = makeServer();
        server.alerts = [{ Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        for (const [when, key, still] of [['', 'srv1|ffmpeg', true], [' by a version that didn\'t say on which server', 'ffmpeg', false]]) {
            const t = await open({ server, hash: '#/home', prefs: { alertsSeen: { [key]: Date.now() } } });
            const before = statusReads(server);
            t.w.location.hash = '#/dashboard';
            await until(() => statusReads(server) > before);
            await wait(60);
            check('alerts: dismissed on an earlier page load' + when + (still ? ': still dismissed' : ': told again, as it may have been another\'s'), !t.card() === still &&
                seenOn(t).join() === (still ? 'ffmpeg' : ''), t.w.localStorage.getItem('sci-prefs'));
            await shut(t);
        }
    }
    {
        // Another server at the same address (another base URL) shares this device's storage: what was dismissed there is
        // still told here, and dismissing it here leaves that as it was.
        const server = makeServer();
        server.alerts = [{ Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        const t = await open({ server, prefs: { alertsSeen: { 'srv2|ffmpeg': Date.now() } } });
        await until(() => t.card(), 500);
        check('alerts: one dismissed on another server at the same address is told on this one', !!t.card() && /FFmpeg is missing/.test(t.card().textContent), t.w.localStorage.getItem('sci-prefs'));
        t.click(t.card().querySelector('[data-sci="alertsSeen"]'));
        await t.w.ServerControlInterface.refresh();
        check('alerts: ...dismissed here, it goes, and stays dismissed there', !t.card() && seenOn(t).join() === 'ffmpeg' && seenOn(t, 'srv2').join() === 'ffmpeg', t.w.localStorage.getItem('sci-prefs'));
        await shut(t);
    }
    {
        const server = makeServer();
        server.admin = false;
        server.alerts = [{ Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        const t = await open({ server });
        await wait(60);
        check('alerts: not for someone who isn\'t an administrator', !t.card() && statusReads(server) === 0);
        await shut(t);
    }
    {
        // Switched off (not in the script's address, as the server adds it): no look every few minutes for them, even
        // with some in the page's first /Status (the server sends none then: the card shows what it sends).
        const server = makeServer();
        server.alerts = [{ Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        const t = await open({ server, timing: { statusEvery: 20, alertsEvery: 60 } });
        await until(() => statusReads(server) > 0);
        await wait(200);
        const looks = statusReads(server);
        check('alerts: switched off: the page\'s one look, none every few minutes after it, alerts or not', looks === 1, looks);
        await shut(t);
    }
    {
        // On (alerts=1 in the script's address): looked for again every few minutes (alertsEvery), on the dashboard's pages,
        // not more often; also while the server has none to send yet (before its first check).
        const server = makeServer();
        const t = await open({ server, query: 'v=1&replace=1&card=1&reload=1&alerts=1', timing: { statusEvery: 20, alertsEvery: 150 } });
        await until(() => statusReads(server) > 0);
        server.alerts = [{ Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        const from = Date.now();
        await until(() => t.card() && /Server health/.test(t.card().textContent), 2000);
        const took = Date.now() - from;
        const looks = statusReads(server);
        check('alerts: a new one shows on the next look, every few minutes', took >= 100 && looks === 2, took + ' ms, ' + looks + ' looks');
        await shut(t);
    }
    {
        // The page's first look failed (a moment without the network): it looks again, and the alerts show.
        const server = makeServer();
        server.statusFails = 1;
        server.alerts = [{ Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        const t = await open({ server, query: 'v=1&replace=1&card=1&reload=1&alerts=1', timing: { statusEvery: 20, alertsEvery: 100 } });
        check('alerts: a first look that failed is made again', await until(() => t.card() && /Server health/.test(t.card().textContent), 2000), statusReads(server) + ' looks');
        await shut(t);
    }
    {
        // A missed restart changes only when someone dismisses it: asked for every few minutes, the alerts off too.
        const server = makeServer();
        server.plan = { Mode: 'at', By: 'admin', AtUtc: new Date(Date.now() - 36e5).toISOString(), Missed: true };
        const t = await open({ server, timing: { statusEvery: 20, alertsEvery: 200 } });
        await until(() => t.card());
        const before = statusReads(server);
        await wait(700);
        const looks = statusReads(server) - before;
        check('card: a missed restart is looked at again every few minutes, not every 30 s', looks >= 2 && looks <= 4, looks + ' looks');
        server.plan = null; // dismissed on another device
        await until(() => !t.card(), 1000);
        check('card: ...so one dismissed on another device goes', !t.card(), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // A look that keeps failing (the plugin removed, the network down): made again every few minutes, not every 30 s.
        const server = makeServer();
        server.statusFails = 1000;
        const t = await open({ server, query: 'v=1&replace=1&card=1&reload=1&alerts=1', timing: { statusEvery: 20, alertsEvery: 200 } });
        await until(() => statusReads(server) > 0);
        await wait(500);
        const looks = statusReads(server);
        check('alerts: a look that keeps failing is made again every few minutes, not every 30 s', looks >= 2 && looks <= 4, looks + ' looks');
        server.statusFails = 0;
        await shut(t);
    }
    {
        // Dismiss marks the alerts this card shows: another tab's Dismiss meanwhile (the list moving up under it) doesn't
        // make it mark one never shown here.
        const server = makeServer();
        const alert = k => ({ Key: k, Problem: true, Text: k + ' is wrong.' });
        server.alerts = ['A', 'B', 'C', 'D'].map(alert);
        const t = await open({ server });
        await until(() => t.card() && /Server health/.test(t.card().textContent));
        t.w.localStorage.setItem('sci-prefs', JSON.stringify({ alertsSeen: { 'srv1|A': Date.now() } })); // another tab's Dismiss
        t.click(t.card().querySelector('[data-sci="alertsSeen"]'));
        const seen = seenOn(t).sort().join();
        check('alerts: Dismiss marks those this card shows, not one another tab\'s Dismiss moved up', seen === 'A,B,C' && !!t.card() && /D is wrong/.test(t.card().textContent),
            seen + ' / ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // A plan and an alert in the card: the alert's words change (a disk filling), the plan's part stays as it is, and
        // a Cancel that failed still says so.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        server.cancelStatus = 403;
        server.alerts = [{ Key: 'disk:media:Warning', Problem: false, Text: 'Low disk: /media has 4.2 GB left.' }];
        const t = await open({ server });
        await until(() => t.card() && t.card().querySelector('[data-sci="cancelPlan"]') && /Server health/.test(t.card().textContent));
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await wait(50);
        const b = t.card().querySelector('[data-sci="cancelPlan"]');
        server.alerts = [{ Key: 'disk:media:Warning', Problem: false, Text: 'Low disk: /media has 4.1 GB left.' }];
        await t.w.ServerControlInterface.refresh();
        const kept = t.card() && t.card().querySelector('[data-sci="cancelPlan"]');
        check('alerts: their words changing leave the plan\'s part as it is: a Cancel that failed still says so',
            kept === b && /Didn't cancel/.test(kept.textContent) && /4\.1 GB/.test(t.card().textContent), t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // From a dashboard page to the Server health page, which shows the alerts itself: the card's go at once, even
        // when that page's /Status fails (a moment without the network).
        const server = makeServer();
        server.alerts = [{ Key: 'ffmpeg', Problem: true, Text: 'FFmpeg is missing.' }];
        const t = await open({ server });
        await until(() => t.card() && /Server health/.test(t.card().textContent));
        server.statusFails = 1;
        const before = statusReads(server);
        t.w.location.hash = '#/configurationpage?name=ServerControlHealth';
        await until(() => statusReads(server) > before);
        await wait(50);
        check('alerts: on the Server health page, the card\'s go at once, even when its /Status fails', !t.card() && server.statusFails === 0,
            t.card() && t.card().textContent);
        // ...and back on another dashboard page they come again at once, from the status this tab holds.
        server.statusFails = 1;
        const back = statusReads(server);
        t.w.location.hash = '#/dashboard';
        await until(() => statusReads(server) > back);
        await wait(50);
        check('alerts: ...back from it on the dashboard, the card drawn again at once, even when its /Status fails',
            !!t.card() && /FFmpeg is missing/.test(t.card().textContent) && server.statusFails === 0, t.card() ? t.card().textContent : 'no card');
        await shut(t);
    }
    {
        // A button that rewrites the card leaves focus on it, so keyboard and screen reader users keep their place:
        // Dismiss on the next alerts' Dismiss or, none left, on the card itself; Cancel restart and Turn off, once the
        // server has answered, on the alerts' Dismiss, else the card. Never on Turn off or Cancel restart, which act at
        // once: a second Enter would. With the card gone, focus is left where it fell.
        const server = makeServer();
        const alert = k => ({ Key: k, Problem: true, Text: k + ' is wrong.' });
        server.alerts = ['A', 'B', 'C', 'D'].map(alert);
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card() && /Server health/.test(t.card().textContent) && /Restart scheduled/.test(t.card().textContent));
        const focused = sel => !!t.card() && t.doc.activeElement === t.card().querySelector(sel);
        const press = sel => {
            const b = t.card().querySelector(sel);
            b.focus();
            t.click(b);
        };
        const where = () => (t.doc.activeElement ? t.doc.activeElement.outerHTML.slice(0, 60) : 'none');
        press('[data-sci="alertsSeen"]');
        check('focus: Dismiss with more alerts: on their Dismiss', focused('[data-sci="alertsSeen"]') && /D is wrong/.test(t.card().textContent), where());
        press('[data-sci="alertsSeen"]');
        check('focus: Dismiss of the last: on the card itself, not on Cancel restart (it acts at once, and a second Enter would)',
            !!t.card() && t.doc.activeElement === t.card() && /Restart scheduled/.test(t.card().textContent), where());
        server.maint = Object.assign({}, maintOn);
        await t.w.ServerControlInterface.refresh();
        press('[data-sci="cancelPlan"]');
        await until(() => !/Restart scheduled/.test(t.card().textContent));
        check('focus: Cancel restart, answered, no alerts: on the card itself, not on Turn off',
            !!t.card() && t.doc.activeElement === t.card() && /Maintenance mode is on/.test(t.card().textContent), where());
        server.alerts = ['E', 'F'].map(alert);
        await t.w.ServerControlInterface.refresh();
        press('[data-sci="maintOff"]');
        await until(() => !/Maintenance mode is on/.test(t.card().textContent));
        check('focus: Turn off, answered: on the alerts\' Dismiss', focused('[data-sci="alertsSeen"]'), where());
        press('[data-sci="alertsSeen"]');
        check('focus: the card gone with the last Dismiss: left where it fell', !t.card() && t.doc.activeElement === t.doc.body, where());
        await shut(t);
    }

    {
        // Cancel restart and Turn off refused: the focus, lost as the button was disabled, is back on it.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card());
        server.cancelStatus = 500;
        const cancel = t.card().querySelector('[data-sci="cancelPlan"]');
        cancel.focus();
        t.click(cancel);
        loseFocus(t.doc);
        await until(() => /Didn't cancel/.test(t.card().textContent));
        await wait(30);
        check('card: Cancel restart refused: the focus is back on it', t.doc.activeElement === t.card().querySelector('[data-sci="cancelPlan"]') && /Didn't cancel/.test(t.doc.activeElement.textContent), t.doc.activeElement.outerHTML.slice(0, 80));
        await shut(t);
    }
    {
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server, timing: { answerIn: 60 } });
        await until(() => t.card());
        server.changeSilent = true;
        t.click(t.card().querySelector('[data-sci="cancelPlan"]'));
        await until(() => /Didn't cancel/.test(t.card().textContent), 500);
        check('card: Cancel restart never answered: it says so, and can be pressed again', /Didn't cancel/.test(t.card().textContent) && !t.card().querySelector('[data-sci="cancelPlan"]').disabled, t.card().textContent);
        await shut(t);
    }

    // ---------------- the dialog
    {
        // The dialog's own answer is newer than the shared one when a look sent after it failed (only the latest look's
        // answer is kept): what Now interrupts is said from the dialog's, as the list of who is watching above it.
        const server = makeServer();
        const t = await open({ server });
        await until(() => statusReads(server) > 0);
        await wait(50);
        server.streams = [{ User: 'Sam', Device: 'Living room TV', Title: 'Film', Transcoding: false }];
        server.statusDelay = 100;
        t.w.ServerControlInterface.openRestartDialog();
        await wait(20);
        server.statusFails = 1;
        await t.w.ServerControlInterface.refresh().catch(() => {});
        await until(() => /Sam/.test(t.dialog().textContent), 1000);
        t.click(t.dialog().querySelector('[data-mode="now"]'));
        const go = t.dialog().querySelector('[data-act="go"]').textContent;
        check('dialog: what Now interrupts, from its own answer when a look sent after it failed', go === 'Restart now, interrupting 1 stream' && /Interrupts 1 stream. It may not go on by itself./.test(t.dialog().textContent),
            go + ' / ' + t.dialog().textContent.slice(0, 200));
        t.dialog().querySelector('[data-act="cancel"]') && t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await shut(t);
    }
    {
        // ...and so is what the plan already scheduled waits for, in the same dialog.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card() && /Restart scheduled/.test(t.card().textContent));
        server.streams = [{ User: 'Sam', Device: 'Living room TV', Title: 'Film', Transcoding: false }];
        server.statusDelay = 100;
        t.w.ServerControlInterface.openRestartDialog();
        await wait(20);
        server.statusFails = 1;
        await t.w.ServerControlInterface.refresh().catch(() => {});
        await until(() => /Sam/.test(t.dialog().textContent), 1000);
        check('dialog: what the plan already scheduled waits for, from its own answer when a look sent after it failed',
            /Already scheduled: When nobody is watching \(waiting for 1 stream\)/.test(t.dialog().textContent), t.dialog().textContent.slice(0, 300));
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await shut(t);
    }
    {
        // A look sent after the dialog's own and kept is newer: what Now interrupts is said from that one.
        const server = makeServer();
        const t = await open({ server });
        await until(() => statusReads(server) > 0);
        await wait(50);
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => /Nobody is watching/.test(t.dialog().textContent), 1000);
        server.streams = [{ User: 'Sam', Device: 'Living room TV', Title: 'Film', Transcoding: false }];
        await t.w.ServerControlInterface.refresh();
        t.click(t.dialog().querySelector('[data-mode="now"]'));
        const go = t.dialog().querySelector('[data-act="go"]').textContent;
        check('dialog: what Now interrupts, from a look kept after its own', go === 'Restart now, interrupting 1 stream' && /Interrupts 1 stream. It may not go on by itself./.test(t.dialog().textContent),
            go + ' / ' + t.dialog().textContent.slice(0, 200));
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await shut(t);
    }
    // The Restart dialog open through a restart nobody told the page of (Docker's, say).
    for (const [mode, held] of [['now', false], ['idle', false], ['now', true]]) { // held: a restart another part of the page asks for
        // With the restart card off, nothing follows the server: the dialog stays, and what it asks for isn't done to the new
        // start until it is asked again, the dialog showing that start.
        const server = makeServer();
        const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1' });
        let answered = null;
        if (held) {
            t.w.fetch('http://srv/System/Restart', { method: 'POST' }).then(r => { answered = r.status; }, e => { answered = e.name; });
        } else {
            t.w.ServerControlInterface.openRestartDialog();
        }
        await until(() => t.dialog() && /DogEar 0\.9\.2\.0/.test(t.dialog().textContent), 500);
        t.click(t.dialog().querySelector('[data-mode="' + mode + '"]'));
        server.boot = 'boot-2';
        server.waiting = [];
        const go = () => t.dialog() && t.dialog().querySelector('[data-act="go"]');
        t.click(go());
        // A double click: the second press comes once it shows the server as it is now, before anyone has read that.
        await wait(200);
        const twice = !!go() && go().disabled;
        if (go()) { t.click(go()); }
        await until(() => t.dialog() && !/DogEar/.test(t.dialog().textContent) && !go().disabled, 2000);
        const words = t.dialog() ? t.dialog().textContent : 'no dialog';
        check('dialog: ' + (held ? 'another\'s request held, ' : '') + mode + ', Jellyfin restarted since it opened: nothing done, it says so and shows the server as it is now', !server.restartRequests && !server.plan &&
            twice && /Jellyfin has restarted since this page last looked/.test(words) && /Nobody is watching/.test(words) && !/DogEar/.test(words) && !go().disabled && answered === null, words);
        if (go()) { t.click(go()); }
        await until(() => !t.dialog() && (!held || answered), 500);
        check('dialog: ...asked again, it is done', !t.dialog() && (!held || answered === 204) && (mode === 'now' ? server.restartRequests === 1 : !!server.plan), server.restartRequests + ' ' + JSON.stringify(server.plan));
        await shut(t);
    }
    // ...and a request held for it: not sent to a start without the plugin (which only the first look needs to say); sent as
    // it was when the server doesn't say which start it runs, as Jellyfin answers it (a slow server restarts, one starting
    // refuses).
    for (const [what, change, words, sent] of [
        ['the plugin gone since', server => { let asked = 0; Object.defineProperty(server, 'noPlugin', { get: () => asked++ < 2 }); }, /isn't loaded on the server/, null],
        ['the plugin not answering', server => { server.bodySilent = true; }, null, 204],
        ['Jellyfin starting', server => { server.state = 'starting'; }, null, 503]]) {
        const server = makeServer();
        const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1' });
        let answered = null;
        t.w.fetch('http://srv/System/Restart', { method: 'POST' }).then(r => { answered = r.status; }, e => { answered = e.name; });
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        change(server);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => (words ? t.dialog() && words.test(t.dialog().textContent) : answered), 2000);
        check('dialog: another\'s request held, ' + what + (words ? ': not sent, and it says so' : ': sent, and answered ' + sent), (words ? !!t.dialog() && words.test(t.dialog().textContent) : !t.dialog()) &&
            answered === sent && server.restartRequests === (sent === 204 ? 1 : 0),
            answered + ' / ' + (t.dialog() ? t.dialog().textContent : 'no dialog'));
        await shut(t);
    }
    {
        // The page only asks which start it is, nothing sent yet: Cancel and Escape still close the dialog, and another
        // choice picked meanwhile is what counts.
        for (const what of ['cancel', 'Escape', 'idle', 'now']) {
            const server = makeServer();
            const t = await open({ server });
            let answered = null;
            t.w.fetch('http://srv/System/Restart', { method: 'POST' }).then(r => { answered = r.status; }, e => { answered = e.name; });
            await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
            server.pingDelay = 200;
            t.click(t.dialog().querySelector('[data-act="go"]'));
            if (what === 'Escape') {
                t.doc.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            } else {
                t.click(t.dialog().querySelector(what === 'cancel' ? '[data-act="cancel"]' : '[data-mode="' + what + '"]'));
            }
            await wait(400);
            const go = t.dialog() && t.dialog().querySelector('[data-act="go"]');
            check('dialog: another\'s request held, Now pressed, then ' + what + ' before it was sent: ' + (what === 'now' ? 'it is, once' : 'it isn\'t'), what === 'now' ? server.restartRequests === 1 && !t.dialog() && answered === 204 : !server.restartRequests &&
                (what === 'idle' ? !!go && !go.disabled && /When nobody is watching/i.test(go.textContent) && answered === null : !t.dialog() && answered === 'AbortError'), answered + ' / ' + (go && go.outerHTML));
            server.pingDelay = 0;
            await wait(300); // the card's last delayed look
            await shut(t);
        }
    }
    {
        // Pressed before the dialog's own look answered, which is of a newer start than the page knew: nothing is sent.
        const server = makeServer();
        const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1' });
        await t.w.ServerControlInterface.refresh();
        let answered = null;
        server.boot = 'boot-2';
        server.statusDelay = 100;
        server.pingDelay = 200;
        t.w.fetch('http://srv/System/Restart', { method: 'POST' }).then(r => { answered = r.status; }, e => { answered = e.name; });
        await until(() => t.dialog(), 500);
        t.click(t.dialog().querySelector('[data-mode="now"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => answered, 500);
        check('dialog: another\'s request held, pressed before it says what the server runs now, a newer start: nothing done', !server.restartRequests && !answered && !!t.dialog(), server.restartRequests + ' ' + answered);
        await shut(t);
    }
    {
        // The page heard of a restart from a quick check, which brings no status: its dialog is of that start, though its own
        // look fails.
        const server = makeServer();
        const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1' });
        await t.w.ServerControlInterface.refresh();
        server.boot = 'boot-2';
        server.statusStatus = 503;
        new t.w.WebSocket('ws://srv/socket?api_key=tok').dispatchEvent(new t.w.Event('close'));
        await wait(8000);
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && /Couldn't ask the server/.test(t.dialog().textContent), 500);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => !t.dialog() || /again only if you still want to/.test(t.dialog().textContent), 500);
        check('dialog: a restart the page heard of before it opened isn\'t one since', server.restartRequests === 1 && !t.dialog(), t.dialog() && t.dialog().textContent);
        await shut(t);
    }
    {
        // Its own look failed (Jellyfin going down as it opened): the start the page knew is still the one asked for.
        const server = makeServer();
        const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1' });
        await t.w.ServerControlInterface.refresh();
        server.statusStatus = 503;
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && /Couldn't ask the server/.test(t.dialog().textContent), 500);
        server.boot = 'boot-2';
        const go = () => t.dialog() && t.dialog().querySelector('[data-act="go"]');
        t.click(go());
        await until(() => t.dialog() && /again only if you still want to/.test(t.dialog().textContent) && !go().disabled, 2000);
        const refused = !server.restartRequests && !!go() && !go().disabled;
        t.click(go());
        await until(() => !t.dialog(), 500);
        check('dialog: Jellyfin restarted since it opened, its own look having failed: nothing done, until it is asked again', refused && server.restartRequests === 1 && !t.dialog(), refused + ' ' + server.restartRequests);
        await shut(t);
    }
    for (const kind of ['restart', 'shutdown']) {
        // Someone starts a film once the page last looked: nothing can be pressed before the dialog, opened with Now chosen
        // (the card's Restart now…) or as the shut-down form, says so.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card() && t.card().querySelector('[data-sci="planNow"]'), 500);
        server.streams = [{ User: 'Ann', Client: 'Web', Device: 'Chrome', Item: 'Alpha' }];
        server.statusDelay = 100;
        if (kind === 'restart') {
            t.click(t.card().querySelector('[data-sci="planNow"]'));
        } else {
            t.w.ServerControlInterface.openRestartDialog(null, 'shutdown');
        }
        const go = () => t.dialog().querySelector('[data-act="go"]');
        const early = go().disabled;
        t.click(t.dialog().querySelector('[data-mode="now"]') || go());
        t.click(go());
        await until(() => !t.dialog() || /1 stream/.test(go().textContent), 500);
        check('dialog: ' + kind + ': its button waits until it says what is interrupted', early && !!t.dialog() && !server.restartRequests && !server.shutdownRequests &&
            !go().disabled && /1 stream/.test(go().textContent), early + ' ' + (t.dialog() ? go().outerHTML : 'closed'));
        server.statusDelay = 0;
        await shut(t);
    }
    {
        // Its look after a lost answer fails: what Now interrupts is said from the page's newest status, not from the
        // dialog's own, older one.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        await armed(t);
        server.streams = [{ User: 'Sam', Device: 'Living room TV', Title: 'Film', Transcoding: false }];
        await t.w.ServerControlInterface.refresh();
        server.restartStatus = 504;
        server.statusStatus = 503;
        const go = () => t.dialog().querySelector('[data-act="go"]');
        t.click(go());
        await until(() => /Couldn't ask the server/.test(t.dialog().textContent), 500);
        const said = t.dialog().querySelector('[data-part="error"]').textContent;
        check('dialog: its look after a lost answer failed: what Now interrupts, from the page\'s newer status', go().textContent === 'Restart now, interrupting 1 stream', go().textContent);
        check('dialog: no answer: it says that Jellyfin may have restarted since, which it can\'t always see', /may have restarted since/.test(said), said);
        await shut(t);
    }
    for (const kind of ['restart', 'shutdown']) {
        for (const looks of [true, false]) {
            // Its answer lost, and Jellyfin started again: done or not (a plan would be gone with the restart), so the dialog
            // says what it knows. Nothing can be sent while it looks again, nor for a second after, whatever is picked.
            // Its look failing, the server refuses the next press, as one of another start.
            const server = makeServer();
            const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1', timing: { answerIn: 100 } });
            t.w.ServerControlInterface.openRestartDialog(null, kind);
            const go = () => t.dialog().querySelector('[data-act="go"]');
            const words = () => (t.dialog() ? t.dialog().querySelector('[data-part="error"]').textContent : 'closed');
            await armed(t);
            server.changeSilent = true;
            t.click(go());
            server.boot = 'boot-2';
            server.statusDelay = 40;
            server.statusStatus = looks ? 0 : 503;
            await until(() => /No answer came back/.test(words()), 500);
            const looking = go().disabled;
            server.changeSilent = false;
            if (looks) {
                await until(() => /again only if you still want to/.test(words()), 500);
            } else {
                await until(() => /Couldn't ask/.test(t.dialog().textContent), 500);
            }
            const told = words();
            if (kind === 'restart') {
                t.click(t.dialog().querySelector('[data-mode="idle"]'));
                t.click(t.dialog().querySelector('[data-mode="now"]'));
            }
            const held = looking && go().disabled;
            await armed(t);
            if (!looks) {
                t.click(go());
                await until(() => /again only if you still want to/.test(words()), 500);
                await armed(t);
            }
            const said = /Jellyfin has restarted since this page last looked/.test(words());
            const early = server.restartRequests || server.shutdownRequests;
            t.click(go());
            await until(() => !t.dialog(), 500);
            check('dialog: ' + kind + ', its answer lost, and Jellyfin started again since' + (looks ? '' : ', which it couldn\'t see') + ': it says so before it is sent again',
                said && held && !early && !t.dialog() && (server.restartRequests || server.shutdownRequests) === 1, [said, held, early, told, words()].join(' | '));
            await shut(t);
        }
    }
    {
        // A shutdown held for the form, which Jellyfin restarted under: it isn't sent to the new start unseen.
        const server = makeServer();
        const t = await open({ server, query: 'v=1&replace=1&card=0&reload=1&s=srv1' });
        let settled = null;
        t.w.fetch('http://srv/System/Shutdown', { method: 'POST' }).then(r => { settled = 'sent ' + r.status; }, e => { settled = e.name; });
        await armed(t);
        server.boot = 'boot-2';
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => settled || /again only if you still want to/.test(t.dialog().textContent), 500);
        const kept = settled === null && !!t.dialog();
        if (kept) {
            await armed(t);
            t.click(t.dialog().querySelector('[data-act="go"]'));
        }
        await until(() => settled, 500);
        check('shutdown: a request held for the form, Jellyfin restarted since: it says so, and lets it go when pressed again', kept && /^sent/.test(settled), kept + ' ' + settled);
        await shut(t);
    }
    for (const first of [null, { Mode: 'idle', By: 'admin' }]) {
        // Another administrator scheduled a restart since the dialog opened: it isn't replaced before it is shown.
        const server = makeServer();
        server.plan = first;
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        server.plan = { Mode: 'at', By: 'Sam', AtUtc: new Date(Date.now() + 36e5).toISOString() };
        t.click(t.dialog().querySelector('[data-mode="countdown"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.dialog() && /again only if you still want to/.test(t.dialog().textContent) && /Already scheduled/.test(t.dialog().textContent) && !t.dialog().querySelector('[data-act="go"]').disabled, 2000);
        const kept = server.plan.By === 'Sam' && !!t.dialog() && /Already scheduled: .*This replaces it/.test(t.dialog().textContent);
        if (t.dialog()) {
            t.click(t.dialog().querySelector('[data-act="go"]'));
        }
        await until(() => !t.dialog(), 500);
        check('dialog: a restart scheduled by another since it opened (' + (first ? 'in place of the one it shows' : 'none before') + '): kept and shown, replaced once asked again', kept && server.plan.Mode === 'countdown',
            kept + ' ' + JSON.stringify(server.plan));
        await shut(t);
    }
    for (const held of [false, true]) {
        // With the card on, but the look after the refusal failing: asked again it is sent, and followed from the start that
        // refused it, not from the old one, which would make the start about to stop look like the one after.
        const server = makeServer();
        const t = await open({ server });
        if (held) {
            t.w.fetch('http://srv/System/Restart', { method: 'POST' }).catch(() => { /* cancelled as the page goes */ });
            await until(() => t.dialog(), 500);
        } else {
            t.w.ServerControlInterface.openRestartDialog('now');
        }
        const go = () => t.dialog().querySelector('[data-act="go"]');
        await armed(t);
        server.boot = 'boot-2';
        server.statusStatus = 503;
        t.click(go());
        await until(() => /again only if you still want to/.test(t.dialog().textContent), 500);
        await armed(t);
        t.click(go());
        await until(() => !t.dialog() && t.card(), 500);
        await wait(200);
        const said = () => (t.card() ? t.card().textContent : 'no card') + (t.navigations.length ? ' (reloaded)' : '');
        const early = said();
        const asked = held ? 'boot-2' : server.lastBody.BootId;
        server.state = 'down';
        await wait(200);
        server.boot = 'boot-3';
        server.state = 'up';
        await until(() => /is back/.test(said()), 3000);
        check('dialog: ' + (held ? 'another\'s request held, ' : '') + 'refused, then sent with the server not read meanwhile: not told as back before Jellyfin has stopped', asked === 'boot-2' && /is restarting/.test(early) && /is back/.test(said()), asked + ' ' + early + ' | ' + said());
        await shut(t);
    }
    for (const knows of [true, false]) {
        // Refused for another's plan, the look after it failing: only that is said, and the start, known still or named by the
        // refusal, is asked.
        const server = makeServer();
        server.statusStatus = knows ? 0 : 503;
        server.state = knows ? 'up' : 'proxy502';
        const t = await open({ server });
        await wait(50);
        server.state = 'up';
        t.w.ServerControlInterface.openRestartDialog('idle');
        const act = a => t.click(t.dialog().querySelector(a));
        await armed(t);
        server.plan = { Mode: 'at', By: 'Sam', AtUtc: new Date(Date.now() + 36e5).toISOString() };
        server.statusStatus = 503;
        act('[data-act="go"]');
        await until(() => /again only if you still want to/.test(t.dialog().textContent), 500);
        const words = t.dialog().textContent;
        await armed(t);
        // Another plan again meanwhile: refused as well, as only the first was told of.
        server.plan = { Mode: 'countdown', By: 'Alex', AtUtc: new Date(Date.now() + 18e5).toISOString() };
        act('[data-act="go"]');
        await wait(20);
        const kept = server.plan.By === 'Alex';
        await armed(t);
        act('[data-act="go"]');
        await until(() => !t.dialog(), 500);
        check('dialog: ...asked again, a plan it was told of is replaced, another since is not', kept && server.plan.Mode === 'idle' && !t.dialog(), kept + JSON.stringify(server.plan));
        t.w.ServerControlInterface.openRestartDialog();
        await armed(t);
        act('[data-mode="now"]');
        act('[data-act="go"]');
        await until(() => !t.dialog(), 500);
        check('dialog: refused for another\'s plan' + (knows ? '' : ', the start not known') + ', the server not read after: says only that, and the next press still names the start', /A restart was scheduled since this page last looked/.test(words) && !/Jellyfin has restarted/.test(words) &&
            server.lastBody.Mode === 'now' && server.lastBody.BootId === 'boot-1', words + JSON.stringify(server.lastBody));
        await shut(t);
    }
    {
        // A proxy's own page in place of the refusal's answer: which of the two it was isn't known, and the next press goes.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog('idle');
        await armed(t);
        server.plan = { Mode: 'at', By: 'Sam', AtUtc: new Date(Date.now() + 36e5).toISOString() };
        server.statusStatus = 503;
        server.bare412 = true;
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => /again only if you still want to/.test(t.dialog().textContent), 500);
        const words = t.dialog().querySelector('[data-part="error"]').textContent;
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => !t.dialog(), 500);
        check('dialog: refused, the answer naming nothing: says either, and asked again it is done', /Jellyfin has restarted, or a restart was scheduled, since/.test(words) && !t.dialog() && server.plan.Mode === 'idle', words);
        await shut(t);
    }
    for (const plugin of [true, false]) {
        // The page never knew the start (its looks failed): the one that answers first is the one about to stop, and a look
        // that fails while it stops doesn't make it the one after.
        const server = makeServer();
        server.statusStatus = 503;
        server.state = 'proxy502';
        const t = await open({ server, timing: { noRestartAfter: 5000 } });
        await wait(50);
        server.state = 'up';
        t.w.ServerControlInterface.openRestartDialog('now');
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => !t.dialog() && t.card(), 500);
        await wait(100);
        server.state = 'proxy502';
        await wait(60);
        server.state = 'up';
        await wait(200);
        const said = () => (t.card() ? t.card().textContent : 'no card');
        const early = said();
        server.boot = 'boot-2';
        server.noPlugin = !plugin;
        await until(() => /is back/.test(said()), 1000);
        check('restart: of a start the page never knew' + (plugin ? '' : ', up again without the plugin') + ', a look failing before it stops: not told as back, and the next start is', server.lastBody.BootId === undefined && /is restarting/.test(early) && /is back/.test(said()), [server.lastBody.BootId, early, said()].join(' | '));
        await shut(t);
    }
    {
        // With the card on, the refusal is how the page hears of that restart: the card tells of it, and the dialog goes.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog('now');
        await until(() => t.dialog() && /DogEar 0\.9\.2\.0/.test(t.dialog().textContent), 500);
        server.boot = 'boot-2';
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.card() && /is back/.test(t.card().textContent), 1000);
        check('dialog: ...with the restart card on, the card tells of that restart, and the dialog goes', !server.restartRequests && !t.dialog() && !!t.card() && /Jellyfin is back/.test(t.card().textContent),
            server.restartRequests + ' ' + !!t.dialog() + ' ' + (t.card() && t.card().textContent));
        await shut(t);
    }
    {
        // Someone is watching: the dialog still picks Now, once it can say what that would interrupt.
        const server = makeServer();
        server.streams = [{ User: 'Sam', Device: 'Living room TV', Title: 'Show · Episode', Transcoding: true }];
        server.tasks = [{ Name: 'Scan media library', Progress: 60.4 }];
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        const before = !t.dialog().querySelector('[aria-checked="true"]') && t.dialog().querySelector('[data-act="go"]').disabled;
        await until(() => /Sam/.test(t.dialog().textContent));
        check('watching: names who and what', /1 person is watching/.test(t.dialog().textContent) && /Living room TV: Show · Episode/.test(t.dialog().textContent) &&
            /transcoding/.test(t.dialog().textContent), t.dialog().textContent);
        check('watching: names running tasks', /Scan media library \(60%\)/.test(t.dialog().textContent));
        check('watching: nothing picked, and nothing to press, before the dialog says who is watching', before);
        check('watching: Now is picked', t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true' && t.dialog().querySelectorAll('[aria-checked="true"]').length === 1);
        check('watching: ...and says it interrupts the stream', t.dialog().querySelector('[data-act="go"]').textContent === 'Restart now, interrupting 1 stream');
        // Keyboard: arrows move the choice, Escape closes.
        const radio = t.dialog().querySelector('[data-mode="now"]');
        radio.focus();
        radio.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        check('keyboard: arrow picks the next choice', t.dialog().querySelector('[data-mode="idle"]').getAttribute('aria-checked') === 'true');
        t.click(t.dialog().querySelector('[data-mode="at"]'));
        check('at: names the time', /^Restart at /.test(t.dialog().querySelector('[data-act="go"]').textContent) && /Viewers are warned 5 minutes before/.test(t.dialog().textContent));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.server.lastBody);
        const atTime = new Date(t.server.lastBody.At);
        check('at: sends a time in the next 24 hours', t.server.lastBody.Mode === 'at' && atTime > Date.now() && atTime - Date.now() <= 24 * 3600 * 1000 && t.server.lastBody.Message === 'Back soon.', JSON.stringify(t.server.lastBody));
        await until(() => !t.dialog()); // answered
        t.w.ServerControlInterface.openRestartDialog();
        t.doc.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        check('keyboard: Escape closes', !t.dialog());
        await shut(t);
    }
    {
        // A dialog failing as it is built leaves nothing on the page; one failing once open puts focus back.
        const t = await open();
        const E = t.w.Element.prototype;
        const qsa = Object.getOwnPropertyDescriptor(E, 'querySelectorAll');
        Object.defineProperty(E, 'querySelectorAll', { ...qsa, value: function (sel) {
            if (this.className === 'sciBackdrop') { throw new Error('broken'); }
            return qsa.value.call(this, sel);
        } });
        const built = new t.w.XMLHttpRequest();
        built.open('POST', 'http://srv/System/Restart');
        built.send();
        Object.defineProperty(E, 'querySelectorAll', qsa);
        check('dialog: one that fails as it is built leaves no backdrop over the page', !t.doc.querySelector('.sciBackdrop') && t.xhrSent.includes(built));
        const scan = t.doc.getElementById('scan');
        scan.focus();
        const clock = t.w.Date.now;
        t.w.Date.now = () => { // read as the dialog, open, asks what is happening
            if (t.dialog()) { throw new Error('broken'); }
            return clock();
        };
        const filled = new t.w.XMLHttpRequest();
        filled.open('POST', 'http://srv/System/Restart');
        filled.send();
        t.w.Date.now = clock;
        check('dialog: one that fails once open puts focus back where it was', !t.dialog() && t.doc.activeElement === scan && t.xhrSent.includes(filled),
            t.doc.activeElement && t.doc.activeElement.outerHTML.slice(0, 60));
        await shut(t);
    }
    {
        // While the dialog's own request is on its way, Cancel, Escape and the backdrop wait for its answer (the server
        // makes the plan either way), which closes the dialog and shows the plan.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        server.restartDelay = 150;
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        const cancelOff = t.dialog().querySelector('[data-act="cancel"]').disabled;
        t.doc.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const escaped = !t.dialog();
        if (!escaped) {
            t.doc.querySelector('.sciBackdrop').dispatchEvent(new t.w.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            t.click(t.doc.querySelector('.sciBackdrop'));
        }
        if (t.dialog()) {
            t.click(t.dialog().querySelector('[data-act="cancel"]'));
        }
        check('dialog: while its request is on its way, Cancel (greyed), Escape and the backdrop leave it open', !escaped && !!t.dialog() && cancelOff, 'closed by Escape: ' + escaped);
        await until(() => !t.dialog() && t.card() && /Restart scheduled/.test(t.card().textContent));
        check('dialog: ...and the answer closes it and shows the plan', !t.dialog() && !!t.card() && /Restart scheduled/.test(t.card().textContent), t.card() && t.card().textContent);
        check('fake server: the delayed request is recorded once', server.requests.filter(r => r.method === 'POST' && /ServerControlInterface\/Restart/.test(r.url)).length === 1);
        await shut(t);
    }
    {
        // Before the settings arrive, the dialog starts from 5 minutes and 04:00; the settings' minutes once they do.
        const server = makeServer();
        const t = await open({ server });
        server.statusDelay = 200;
        t.w.ServerControlInterface.openRestartDialog();
        const part = name => t.dialog().querySelector('[data-part="' + name + '"]');
        check('dialog: before the settings arrive, 5 minutes and 04:00', part('minutes').value === '5' && part('time').value === '04:00', part('minutes').value + ' ' + part('time').value);
        await until(() => part('minutes').value === '7');
        check('dialog: ...the settings\' minutes once they do, the time as it was', part('time').value === '04:00', part('time').value);
        server.statusDelay = 0;
        await shut(t);
    }
    {
        // Minutes typed before the server's settings arrive are kept: the button says them, and sends them.
        const server = makeServer();
        const t = await open({ server });
        server.statusDelay = 200;
        t.w.ServerControlInterface.openRestartDialog();
        const minutes = t.dialog().querySelector('[data-part="minutes"]');
        minutes.value = '12';
        minutes.dispatchEvent(new t.w.Event('input', { bubbles: true }));
        await until(() => /Nobody is watching/.test(t.dialog().textContent));
        server.statusDelay = 0;
        const go = t.dialog().querySelector('[data-act="go"]');
        check('dialog: minutes typed before the settings arrive are kept', minutes.value === '12' && go.textContent === 'Restart in 12 minutes', minutes.value + ' ' + go.textContent);
        await shut(t);
    }
    {
        // The settings' message deleted stays deleted when the dialog asks the server again after a lost answer.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog('countdown');
        const box = () => t.dialog().querySelector('[data-part="message"]');
        await until(() => box().value === 'Back soon.');
        box().value = '';
        box().dispatchEvent(new t.w.Event('input', { bubbles: true }));
        server.restartStatus = 502;
        const before = statusReads(server);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => statusReads(server) > before);
        await wait(30);
        check('dialog: a message deleted stays so when the server is asked again', box().value === '' && server.lastBody.Message === '', box().value);
        await shut(t);
    }
    {
        // The server's settings couldn't be asked for: their message goes all the same (the server's own, when none is sent),
        // unless one was written.
        for (const written of [null, '', 'Mine']) {
            const server = makeServer();
            const t = await open({ server, timing: { answerIn: 60 } });
            server.statusSilent = true;
            t.w.ServerControlInterface.openRestartDialog('countdown');
            if (written !== null) {
                const box = t.dialog().querySelector('[data-part="message"]');
                box.value = written;
                box.dispatchEvent(new t.w.Event('input', { bubbles: true }));
            }
            await armed(t);
            t.click(t.dialog().querySelector('[data-act="go"]'));
            await until(() => server.lastBody);
            check('dialog: sent without the settings, which never came: ' + (written === null ? 'no message, for the server to put its own' : 'the message as written ("' + written + '")'),
                written === null ? !('Message' in server.lastBody) : server.lastBody.Message === written, JSON.stringify(server.lastBody));
            await shut(t);
        }
    }
    {
        // A request nothing answers doesn't lock the page behind the dialog: after a while it says so, and can be closed.
        const seen = [];
        for (const kind of ['restart', 'shutdown']) {
            const server = makeServer();
            const t = await open({ server, timing: { answerIn: 60 } });
            t.w.ServerControlInterface.openRestartDialog(kind === 'restart' ? 'now' : null, kind);
            await until(() => !/Checking what is happening/.test(t.dialog().textContent));
            server.changeSilent = true;
            t.click(t.dialog().querySelector('[data-act="go"]'));
            const busy = t.dialog().querySelector('[data-act="cancel"]').disabled;
            await until(() => /No answer came back/.test(t.dialog().textContent), 500);
            const said = /No answer came back/.test(t.dialog().textContent);
            t.click(t.dialog().querySelector('[data-act="cancel"]'));
            seen.push(busy, said, !t.dialog());
            await shut(t);
        }
        check('dialog: a restart or shutdown never answered: said after a while, and Cancel closes it', seen.every(Boolean), seen.join());
    }
    {
        // Refused: the focus, which a browser takes off the pressed button as it is disabled, is back on it. Lost
        // meanwhile, Tab goes into the dialog, not to the page under it.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog('now');
        await until(() => !/Checking what is happening/.test(t.dialog().textContent));
        // jsdom lays nothing out: offsetParent, which the dialog asks, is given on this dialog's own controls.
        t.dialog().querySelectorAll('button,input,textarea,[role=radio]').forEach(e => Object.defineProperty(e, 'offsetParent', { value: t.doc.body }));
        const go = t.dialog().querySelector('[data-act="go"]');
        const tab = () => { const e = new t.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }); t.doc.activeElement.dispatchEvent(e); return e.defaultPrevented; };
        server.restartStatus = 500;
        server.restartDelay = 60;
        go.focus();
        t.click(go);
        loseFocus(t.doc);
        const kept = tab() && t.dialog().contains(t.doc.activeElement);
        loseFocus(t.doc);
        await until(() => /didn't accept it/.test(t.dialog().textContent));
        check('dialog: refused: the focus is back on the button pressed', t.doc.activeElement === go, t.doc.activeElement.outerHTML.slice(0, 80));
        check('dialog: Tab with the focus lost goes into the dialog', kept);
        await shut(t);
    }
    {
        // A time less than a minute ahead is today's (or the next minute's past midnight), not tomorrow's, which is
        // more than 24 hours away: the server refuses it.
        const server = makeServer();
        const t = await open({ server });
        if (60000 - Date.now() % 60000 < 3000) {
            await wait(3500);
        }
        const next = new Date(Date.now() + 60000);
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        const time = t.dialog().querySelector('[data-part="time"]');
        time.value = String(next.getHours()).padStart(2, '0') + ':' + String(next.getMinutes()).padStart(2, '0');
        time.dispatchEvent(new t.w.Event('input', { bubbles: true }));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => server.lastBody);
        const ahead = server.lastBody ? new Date(server.lastBody.At) - Date.now() : NaN;
        check('at: a time less than a minute ahead is sent as that time, not tomorrow\'s', ahead > 0 && ahead <= 60000, time.value + ' ' + ahead);
        await shut(t);
    }
    {
        // The time passed between the dialog's saying today and the click: it says so rather than send tomorrow's; sent
        // again, once it says tomorrow, it goes.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        const RealDate = t.w.Date;
        const clock = fakeDate(t.w, new RealDate(2026, 5, 10, 21, 59, 58).getTime());
        const time = t.dialog().querySelector('[data-part="time"]');
        time.value = '22:00';
        time.dispatchEvent(new t.w.Event('input', { bubbles: true }));
        clock.now += 3000;
        t.click(t.dialog().querySelector('[data-act="go"]'));
        const error = t.dialog().querySelector('[data-part="error"]');
        await until(() => !error.hidden || server.lastBody, 500);
        check('at: the time passed before the click: the dialog says so, and sends nothing', !error.hidden && /just passed/.test(error.textContent) && !server.lastBody,
            error.textContent + ' ' + JSON.stringify(server.lastBody));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => server.lastBody, 500);
        t.w.Date = RealDate;
        check('at: sent again: tomorrow\'s', !!server.lastBody && new Date(server.lastBody.At).getTime() === new Date(2026, 5, 11, 22, 0).getTime(), JSON.stringify(server.lastBody));
        await shut(t);
    }
    {
        // On the day the clocks go back, tomorrow's same time can be 25 hours away: the dialog says so, rather than
        // send a time the server refuses (more than 24 hours ahead).
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        const tz = process.env.TZ;
        process.env.TZ = 'Europe/London'; // back an hour at 02:00 on 25 October 2026
        const RealDate = t.w.Date;
        fakeDate(t.w, new RealDate(2026, 9, 24, 10, 30).getTime());
        const time = t.dialog().querySelector('[data-part="time"]');
        time.value = '10:00';
        time.dispatchEvent(new t.w.Event('input', { bubbles: true }));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        const error = t.dialog().querySelector('[data-part="error"]');
        await until(() => !error.hidden || server.lastBody, 500);
        t.w.Date = RealDate;
        if (tz === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = tz;
        }
        check('at: 25 hours away (the clocks go back tonight): the dialog says so, and sends nothing',
            !error.hidden && /more than 24 hours away/.test(error.textContent) && !server.lastBody && !t.dialog().querySelector('[data-act="go"]').disabled,
            error.textContent + ' ' + JSON.stringify(server.lastBody));
        await shut(t);
    }
    {
        // The dialog failing to open, from the settings page's opener and from the card's Restart now…: no error, and
        // the settings page hears it didn't open (it then asks as Jellyfin does).
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card() && t.card().querySelector('[data-sci="planNow"]'));
        t.doc.addEventListener = function () { throw new Error('broken'); };
        let opened, threw = false;
        try {
            opened = t.w.ServerControlInterface.openRestartDialog();
        } catch (e) {
            threw = true;
        }
        t.click(t.card().querySelector('[data-sci="planNow"]'));
        delete t.doc.addEventListener;
        check('dialog: one that fails to open says so to the settings page, and the card\'s Restart now… throws nothing', !threw && opened === false && !t.dialog() && t.errors.length === 0,
            threw + ' ' + opened + ' ' + t.errors.join(' | '));
        check('dialog: ...and one that opens says so', t.w.ServerControlInterface.openRestartDialog() === true && !!t.dialog());
        await shut(t);
    }
    {
        // The dialog's own request still on its way when the server's restart closes it, and a held request opens a new
        // dialog: the answer leaves the new one open, its request still held.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        server.restartDelay = 150;
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        // The server says it is restarting: the one thing that closes a dialog whose request is on its way.
        new t.w.WebSocket('ws://srv/socket?api_key=tok').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        await until(() => server.plan);
        await wait(50);
        check('dialog: an answer for a dialog closed meanwhile leaves a newer one open, its request still held', !!t.dialog() && !xhr.aborted && t.xhrSent.length === 0);
        await shut(t);
    }
    {
        // A held request whose dialog is closed (by the server's restart) while its plan is on its way is cancelled once,
        // not again by the answer.
        const server = makeServer();
        const t = await open({ server });
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Restart');
        const heard = [];
        xhr.onabort = () => heard.push('abort');
        xhr.send();
        server.restartDelay = 150;
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        // The server says it is restarting: the one thing that closes a dialog whose request is on its way.
        new t.w.WebSocket('ws://srv/socket?api_key=tok').dispatchEvent(new t.w.MessageEvent('message', { data: JSON.stringify({ MessageType: 'ServerRestarting' }) }));
        await until(() => server.plan);
        await wait(50);
        check('dialog: a held request is cancelled once, though the plan sent answers after the dialog closed', heard.join() === 'abort' && t.xhrSent.length === 0, heard.join());
        await shut(t);
    }
    {
        // The answer acts on the choice sent, not on one clicked while it was on its way.
        const server = makeServer();
        const t = await open({ server });
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        const minutes = t.dialog().querySelector('[data-part="minutes"]');
        minutes.value = '0';
        minutes.dispatchEvent(new t.w.Event('input', { bubbles: true }));
        check('dialog: 0 minutes is the least, 1', t.dialog().querySelector('[data-act="go"]').textContent === 'Restart in 1 minute', t.dialog().querySelector('[data-act="go"]').textContent);
        server.restartDelay = 150;
        t.click(t.dialog().querySelector('[data-mode="idle"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        t.click(t.dialog().querySelector('[data-mode="now"]'));
        await until(() => t.card() && /Restart scheduled|restarting/i.test(t.card().textContent));
        check('dialog: the answer acts on the choice sent (a plan), not on one clicked meanwhile (Now)',
            !!t.card() && /Restart scheduled/.test(t.card().textContent) && !/restarting/i.test(t.card().textContent) && server.lastBody.Mode === 'idle', t.card() && t.card().textContent);
        await shut(t);
    }
    {
        // The dialog's other paths: a second request while it is open, the backdrop, typed minutes and time, Space, Tab,
        // the notification choice, the server refusing, and no answer about what is happening.
        const server = makeServer();
        const t = await open({ server });
        const held = () => {
            const xhr = new t.w.XMLHttpRequest();
            xhr.open('POST', 'http://srv/System/Restart');
            xhr.aborted = false;
            xhr.abort = () => { xhr.aborted = true; };
            xhr.send();
            return xhr;
        };
        const first = held();
        const second = held();
        check('dialog: a second request while it is open is cancelled; the open one still decides',
            second.aborted && !first.aborted && t.doc.querySelectorAll('.sciDialog').length === 1 && t.xhrSent.length === 0);
        const backdrop = t.doc.querySelector('.sciBackdrop');
        const press = el => el.dispatchEvent(new t.w.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        press(t.dialog().querySelector('[data-part="message"]'));
        t.click(backdrop);
        check('dialog: a drag from inside it that ends beside it leaves it open', !!t.dialog() && !first.aborted);
        press(backdrop);
        t.click(backdrop);
        check('dialog: a click beside it cancels the held request', first.aborted && !t.dialog());

        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && t.dialog().querySelector('[data-mode="now"]').getAttribute('aria-checked') === 'true');
        const part = name => t.dialog().querySelector('[data-part="' + name + '"]');
        const picked = () => t.dialog().querySelector('[aria-checked="true"]').getAttribute('data-mode');
        const go = () => t.dialog().querySelector('[data-act="go"]');
        part('minutes').value = '12';
        part('minutes').dispatchEvent(new t.w.Event('input', { bubbles: true }));
        check('dialog: typing minutes picks the countdown and names them', picked() === 'countdown' && go().textContent === 'Restart in 12 minutes', go().textContent);
        part('time').value = '23:30';
        part('time').dispatchEvent(new t.w.Event('input', { bubbles: true }));
        check('dialog: typing a time picks it', picked() === 'at' && /^Restart at /.test(go().textContent), go().textContent);
        t.dialog().querySelector('[data-mode="idle"]').dispatchEvent(new t.w.KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        check('keyboard: Space picks a choice', picked() === 'idle' && go().textContent === 'Restart when nobody is watching' && part('messageBox').hidden);

        // Tab keeps focus in the dialog (jsdom lays nothing out: every element counts as shown here).
        const offsetParent = Object.getOwnPropertyDescriptor(t.w.HTMLElement.prototype, 'offsetParent');
        Object.defineProperty(t.w.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.ownerDocument.body; } });
        const radio = t.dialog().querySelector('.sciOption[tabindex="0"]');
        go().focus();
        t.doc.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        const wrapped = t.doc.activeElement === radio;
        t.doc.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
        check('keyboard: Tab goes round inside the dialog, both ways', wrapped && t.doc.activeElement === go() && radio.getAttribute('data-mode') === 'idle', t.doc.activeElement.outerHTML.slice(0, 80));
        Object.defineProperty(t.w.HTMLElement.prototype, 'offsetParent', offsetParent);

        part('notify').checked = true;
        server.restartStatus = 500;
        t.click(go());
        await until(() => !part('error').hidden);
        check('dialog: the server refusing: says so (not that nothing was changed: a press before, its answer lost, may have been taken), and it can be tried again',
            /didn't accept it \(HTTP 500\)\.$/.test(part('error').textContent) && !go().disabled && server.plan === null, part('error').textContent);
        const lost = [];
        for (const how of [true, 504, 521]) {
            server.restartStatus = 0;
            server.restartAnswerLost = how;
            part('error').hidden = true;
            t.click(go());
            await until(() => !part('error').hidden && /Already scheduled/.test(part('now').textContent), 500);
            lost.push(part('error').textContent + ' ' + part('now').textContent);
            await armed(t);
            server.plan = null;
        }
        server.restartAnswerLost = false;
        check('dialog: the answer lost (no connection, or a proxy\'s 504): not said that nothing was changed, nor that Jellyfin may have restarted, and the server asked again, whose plan shows',
            lost.every(x => /may or may not have taken it\. See/.test(x) && !/Nothing was changed/.test(x) && /Already scheduled: When nobody is watching/.test(x)) && !go().disabled, lost.join(' / '));
        // A reverse proxy's 404 (Jellyfin's route gone for a moment), the server fine before and after.
        server.restartStatus = 404;
        part('error').hidden = true;
        t.click(go());
        await until(() => !part('error').hidden);
        await armed(t);
        check('dialog: a proxy\'s 404, the plugin answering all the same: not taken for the plugin gone', /may or may not have taken it/.test(part('error').textContent) && !go().disabled, part('error').textContent);
        check('dialog: the notification choice is kept', JSON.parse(t.w.localStorage.getItem('sci-prefs')).notify === true, t.w.localStorage.getItem('sci-prefs'));
        server.noPlugin = true;
        t.click(go());
        await until(() => /isn't loaded/.test(part('error').textContent));
        check('dialog: the plugin missing on the server: says to use Jellyfin\'s own button', /Restart from Jellyfin's own button instead/.test(part('error').textContent), part('error').textContent);
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        // ...which then works: the dashboard's button reaches Jellyfin's own confirm, and its request goes.
        t.click(t.doc.querySelector('#restart svg'));
        const own = new t.w.XMLHttpRequest();
        own.open('POST', 'http://srv/System/Restart');
        own.send();
        check('dialog: ...and then Jellyfin\'s own button and restart request are Jellyfin\'s again', !t.dialog() && t.reactClicks.length === 1 && t.xhrSent.includes(own),
            t.reactClicks.join() + ' ' + !!t.dialog());

        server.noPlugin = false;
        server.restartStatus = 0;
        server.statusStatus = 500;
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => /Couldn't ask/.test(part('now').textContent));
        check('dialog: no answer about the server: says so, and Now is picked', /Couldn't ask the server what is happening \(HTTP 500\)\./.test(part('now').textContent) && picked() === 'now', part('now').textContent);
        check('no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }

    {
        // The Restart dialog's own words, pinned before a shut-down form shares its code: the title, what waits for the
        // restart (a removed plugin too, and Jellyfin's own "restart needed" alone), the notification choice, and the
        // notification once the server is back.
        const server = makeServer();
        server.waiting.push({ Name: 'Old', Version: '1.0.0.0', Status: 'Deleted' });
        const t = await open({ server });
        const { w, doc } = t;
        t.click(doc.querySelector('#restart svg'));
        await until(() => /Waiting for this restart/.test(t.dialog().textContent));
        const text = t.dialog().textContent;
        check('restart words: the title', t.dialog().querySelector('#sciDialogTitle').textContent === 'Restart Jellyfin');
        check('restart words: the plugins waiting, a removed one marked', /Waiting for this restart: DogEar 0\.9\.2\.0, Old 1\.0\.0\.0 \(removed\)\./.test(text), text);
        check('restart words: the notification choice', /Tell me when it's back, with a notification and a sound, if this tab is in the background/.test(text), text);
        check('restart words: Now has the focus', doc.activeElement === t.dialog().querySelector('[data-mode="now"]'), doc.activeElement.outerHTML.slice(0, 80));
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        server.waiting = [];
        server.pendingRestart = true;
        t.w.ServerControlInterface.openRestartDialog();
        await until(() => t.dialog() && !/Checking what is happening/.test(t.dialog().textContent));
        check('restart words: Jellyfin\'s own "restart needed", with no plugin waiting', /Jellyfin says a restart is needed to apply changes\./.test(t.dialog().textContent), t.dialog().textContent);
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        delete server.pendingRestart;
        // Back in the background, with notifications chosen and allowed: what the notification says.
        w.localStorage.setItem('sci-prefs', JSON.stringify({ notify: true }));
        const shown = [];
        w.Notification = function (title, options) { shown.push(title + ' | ' + options.body); };
        w.Notification.permission = 'granted';
        Object.defineProperty(doc, 'hidden', { configurable: true, get: () => true });
        announce(t);
        await until(() => t.card());
        server.state = 'down';
        await wait(60);
        server.boot = 'boot-2';
        server.state = 'up';
        await until(() => shown.length > 0, 1000);
        delete doc.hidden;
        delete w.Notification;
        check('restart words: the notification once back', shown.join() === 'Jellyfin is back | The restart has finished.', shown.join());
        check('no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }

    // ---------------- the shut-down form
    {
        // The dashboard's Shut down button opens the dialog's shut-down form, never Jellyfin's confirm: what a shutdown
        // stops, what follows it (in a container), Cancel first; Shut down asks the plugin, which notes who asked.
        const server = makeServer();
        server.streams = [{ User: 'Sam', Device: 'Living room TV', Title: 'Film', Transcoding: false }];
        server.plan = { Mode: 'idle', By: 'admin' };
        server.maint = { On: true, Message: 'Work', UntilUtc: new Date(Date.now() + 3600e3).toISOString() };
        server.waiting.push({ Name: 'Old', Version: '1.0.0.0', Status: 'Deleted' });
        const t = await open({ server });
        const { doc, click, reactClicks } = t;
        click(doc.querySelector('#shutdown svg'));
        check('shutdown: the button opens the shut-down form, and Jellyfin\'s own handler doesn\'t run',
            !!t.dialog() && t.dialog().querySelector('#sciDialogTitle').textContent === 'Shut down Jellyfin' && reactClicks.length === 0, reactClicks.join());
        check('shutdown: before the server answers, it says nothing of what follows', /Whether something starts it again depends on how it is run/.test(t.dialog().textContent), t.dialog().textContent);
        check('shutdown: Cancel has the focus', doc.activeElement === t.dialog().querySelector('[data-act="cancel"]'), doc.activeElement.outerHTML.slice(0, 80));
        await until(() => /Sam/.test(t.dialog().textContent));
        const text = t.dialog().textContent;
        check('shutdown: in a container, says Docker often starts it again, and how to keep it stopped',
            /Docker or Podman, or the image's own supervisor, often starts Jellyfin again at once/.test(text) && /docker stop or podman stop/.test(text), text);
        check('shutdown: the plugins waiting are said to take effect at the next start', /Waiting for Jellyfin's next start: DogEar 0\.9\.2\.0, Old 1\.0\.0\.0 \(removed\)\. The changes take effect when it next starts\./.test(text), text);
        check('shutdown: the scheduled restart is dropped', /Already scheduled: .*\. Shutting down drops it\./.test(text), text);
        check('shutdown: maintenance mode stays on until its end', /Maintenance mode stays on until .*: only administrators get back in\./.test(text), text);
        check('shutdown: no choices of when, and the button says what it stops',
            !t.dialog().querySelector('.sciOption') && t.dialog().querySelector('[data-act="go"]').textContent === 'Shut down, stopping 1 stream', t.dialog().querySelector('[data-act="go"]').textContent);
        check('shutdown: the notification choice speaks of a start', /Tell me if it starts again, with a notification and a sound/.test(text), text);

        // Tab keeps focus in the form.
        const offsetParent = Object.getOwnPropertyDescriptor(t.w.HTMLElement.prototype, 'offsetParent');
        Object.defineProperty(t.w.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.ownerDocument.body; } });
        t.dialog().querySelector('[data-act="go"]').focus();
        doc.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        const wrapped = doc.activeElement === t.dialog().querySelector('[data-part="notify"]') || doc.activeElement === t.dialog().querySelector('[data-act="cancel"]');
        Object.defineProperty(t.w.HTMLElement.prototype, 'offsetParent', offsetParent);
        check('shutdown: Tab goes round inside the form', wrapped, doc.activeElement.outerHTML.slice(0, 80));

        // While its request is on its way, nothing in it can be pressed.
        server.shutdownDelay = 100;
        click(t.dialog().querySelector('[data-act="go"]'));
        const busy = ['go', 'cancel', 'restart'].every(a => t.dialog().querySelector('[data-act="' + a + '"]').disabled);
        await until(() => !t.dialog());
        await until(() => t.card());
        const post = server.requests.find(r => r.method === 'POST' && /Shutdown/.test(r.url));
        check('shutdown: while its request is on its way, Cancel, Restart instead and Shut down are disabled', busy);
        check('shutdown: Shut down asks the plugin, signed in, and the card follows a shutdown',
            server.shutdownRequests === 1 && post && /ServerControlInterface\/Shutdown\?boot=boot-1$/.test(post.url) && post.auth === 'MediaBrowser Token="tok"' &&
            /shutting down/.test(t.card().textContent), JSON.stringify(post) + ' ' + (t.card() && t.card().textContent));
        check('no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }
    {
        // Not in a container: it says Jellyfin stays stopped unless a service manager starts it. The server's look
        // failing: it says so, and the neutral words stay.
        const server = makeServer();
        server.inContainer = false;
        const t = await open({ server });
        t.click(t.doc.querySelector('#shutdown svg'));
        await until(() => /service manager/.test(t.dialog().textContent));
        check('shutdown: not in a container: stays stopped unless a service manager starts it',
            /Jellyfin stops\. Unless a service manager starts it again, it stays stopped until it is started on the computer it runs on: nothing in the web client can start it\./.test(t.dialog().textContent),
            t.dialog().textContent);
        check('shutdown: nobody watching: the button just says Shut down', t.dialog().querySelector('[data-act="go"]').textContent === 'Shut down');
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        server.statusStatus = 500;
        t.click(t.doc.querySelector('#shutdown svg'));
        await until(() => /Couldn't ask/.test(t.dialog().textContent));
        check('shutdown: no answer about the server: says so, and nothing of what follows', /Whether something starts it again depends on how it is run/.test(t.dialog().textContent) &&
            !t.dialog().querySelector('[data-act="go"]').disabled, t.dialog().textContent);
        server.statusStatus = 0;
        // Refused (a restart already under way): says so, and not that nothing was changed, as the press before may be why.
        server.shutdownStatus = 409;
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => !t.dialog().querySelector('[data-part="error"]').hidden);
        check('shutdown: refused, as Jellyfin is stopping already: says so, not that nothing was changed, and it can be tried again', /Jellyfin is already restarting or shutting down\./.test(t.dialog().textContent) &&
            !t.dialog().querySelector('[data-act="go"]').disabled, t.dialog().textContent);
        // The plugin gone from the server: Jellyfin's own button takes over.
        server.noPlugin = true;
        t.dialog().querySelector('[data-act="go"]').focus();
        t.click(t.dialog().querySelector('[data-act="go"]'));
        loseFocus(t.doc);
        await until(() => /isn't loaded/.test(t.dialog().textContent));
        check('shutdown: ...and its buttons are off, as they can do nothing, with the focus on Cancel', t.dialog().querySelector('[data-act="go"]').disabled &&
            t.dialog().querySelector('[data-act="shutdown-restart"], [data-part="restart"]').disabled && t.doc.activeElement === t.dialog().querySelector('[data-act="cancel"]'), t.doc.activeElement.outerHTML.slice(0, 80));
        check('shutdown: the plugin missing on the server: says to use Jellyfin\'s own button', /Shut down from Jellyfin's own button instead/.test(t.dialog().textContent));
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        t.click(t.doc.querySelector('#shutdown svg'));
        check('shutdown: ...which then reaches Jellyfin\'s own confirm', !t.dialog() && t.reactClicks.length === 1, t.reactClicks.join());
        check('no errors', t.errors.length === 0, t.errors.join(' | '));
        await shut(t);
    }
    {
        // A shutdown asked for elsewhere in the web client (fetch here) waits for the form: Cancel and Escape cancel it
        // (an AbortError naming the shutdown), Shut down lets it go as it was.
        const t = await open();
        let settled = null;
        t.w.fetch('http://srv/System/Shutdown', { method: 'POST' }).then(r => { settled = 'sent ' + r.status; }, e => { settled = e.name + ': ' + e.message; });
        await wait(10);
        const heldForm = !!t.dialog() && /Shut down Jellyfin/.test(t.dialog().textContent) && settled === null;
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await until(() => settled);
        check('shutdown: a request held for the form, cancelled: an AbortError naming the shutdown, nothing sent',
            heldForm && settled === 'AbortError: Shutdown cancelled' && !t.server.requests.some(r => /System\/Shutdown/.test(r.url)), heldForm + ' ' + settled);
        settled = null;
        t.w.fetch('http://srv/System/Shutdown', { method: 'POST' }).then(r => { settled = 'sent ' + r.status; }, e => { settled = e.name; });
        await wait(10);
        t.doc.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await until(() => settled);
        check('shutdown: Escape cancels it too', settled === 'AbortError' && !t.dialog(), settled);
        settled = null;
        t.w.fetch('http://srv/System/Shutdown', { method: 'POST' }).then(r => { settled = 'sent ' + r.status; }, e => { settled = e.name; });
        await armed(t);
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => settled);
        check('shutdown: Shut down lets Jellyfin\'s own request go, and the plugin\'s isn\'t asked',
            /^sent/.test(settled) && t.server.requests.some(r => /System\/Shutdown/.test(r.url)) && !t.server.shutdownRequests && !t.dialog(), settled);
        await shut(t);
    }
    {
        // Restart instead: the held shutdown is cancelled, and the Restart dialog opens as its button opens it, with
        // Now focused; its Now restarts, and the shutdown is never sent.
        const t = await open();
        const xhr = new t.w.XMLHttpRequest();
        xhr.open('POST', 'http://srv/System/Shutdown');
        xhr.abort = () => { xhr.aborted = true; };
        xhr.send();
        await until(() => t.dialog() && !/Checking what is happening/.test(t.dialog().textContent));
        t.click(t.dialog().querySelector('[data-act="restart"]'));
        check('shutdown: Restart instead cancels the held shutdown and opens the Restart dialog, Now focused',
            !!xhr.aborted && !!t.dialog() && t.dialog().querySelector('#sciDialogTitle').textContent === 'Restart Jellyfin' &&
            t.doc.activeElement === t.dialog().querySelector('[data-mode="now"]'), !!xhr.aborted + ' ' + (t.dialog() && t.dialog().textContent.slice(0, 80)));
        await until(() => /Waiting for this restart/.test(t.dialog().textContent));
        t.click(t.dialog().querySelector('[data-mode="now"]'));
        t.click(t.dialog().querySelector('[data-act="go"]'));
        await until(() => t.server.restartRequests === 1);
        check('shutdown: ...whose Now asks the plugin to restart, and the shutdown is never sent',
            t.server.requests.some(r => r.method === 'POST' && /ServerControlInterface\/Restart$/.test(r.url)) && t.xhrSent.length === 0, t.xhrSent.length);
        await shut(t);
    }
    {
        // The dialog off, or someone not an administrator: the button is Jellyfin's own.
        const off = await open({ query: 'v=1&replace=0&card=1&reload=1' });
        off.click(off.doc.querySelector('#shutdown svg'));
        const server = makeServer();
        server.admin = false;
        const viewer = await open({ server });
        viewer.click(viewer.doc.querySelector('#shutdown svg'));
        check('shutdown: the dialog off, or not an administrator: Jellyfin\'s own handler has the click',
            !off.dialog() && off.reactClicks.length === 1 && !viewer.dialog() && viewer.reactClicks.length === 1, off.reactClicks.join() + ' / ' + viewer.reactClicks.join());
        await shut(off);
        await shut(viewer);
    }
    {
        // Started again in the background, with notifications chosen: the notification says it started again.
        const t = await open({ query: 'v=1&replace=1&card=1&reload=0' });
        const { w, doc } = t;
        w.localStorage.setItem('sci-prefs', JSON.stringify({ notify: true }));
        const shown = [];
        w.Notification = function (title, options) { shown.push(title + ' | ' + options.body); };
        w.Notification.permission = 'granted';
        Object.defineProperty(doc, 'hidden', { configurable: true, get: () => true });
        announce(t, 'ServerShuttingDown');
        await until(() => t.card());
        t.server.state = 'down';
        await wait(60);
        t.server.boot = 'boot-2';
        t.server.state = 'up';
        await until(() => shown.length > 0, 1000);
        delete doc.hidden;
        delete w.Notification;
        check('shutdown: the notification once it started again', shown.join() === 'Jellyfin started again | It started again after shutting down.', shown.join());
        await shut(t);
    }
    {
        // Jellyfin's own "restart needed" alone, in the form: it applies at the next start.
        const server = makeServer();
        server.waiting = [];
        server.pendingRestart = true;
        const t = await open({ server });
        t.click(t.doc.querySelector('#shutdown svg'));
        await until(() => /restart is needed/.test(t.dialog().textContent));
        check('shutdown: Jellyfin\'s own "restart needed": it applies when it next starts', /Jellyfin says a restart is needed to apply changes: they apply when it next starts\./.test(t.dialog().textContent), t.dialog().textContent);
        t.click(t.dialog().querySelector('[data-act="cancel"]'));
        await shut(t);
    }

    // ---------------- start
    {
        // jellyfin-web's router (createHashRouter) moves with history.pushState, which fires neither hashchange nor
        // popstate: the next request the page sends has the script look again. So the dashboard opened from the menu gets
        // its card, going back looks once (popstate and hashchange both fire), and signing in as someone else is noticed.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server, hash: '#/home' });
        const noneAtHome = !t.card();
        t.w.history.pushState(null, '', '#/dashboard');
        await t.w.fetch('http://srv/System/Info/Public');
        await until(() => t.card(), 500);
        check('start: a page the router goes to (pushState) is looked at with its next request: the dashboard gets its card',
            noneAtHome && !!t.card() && /Restart scheduled/.test(t.card().textContent), noneAtHome + ' ' + (t.card() && t.card().textContent));
        const before = statusReads(server);
        t.w.history.replaceState(null, '', '#/dashboard/plugins');
        t.w.dispatchEvent(new t.w.PopStateEvent('popstate'));
        t.w.dispatchEvent(new t.w.HashChangeEvent('hashchange'));
        await wait(50);
        check('start: going back (popstate, then hashchange) looks once', statusReads(server) === before + 1, statusReads(server) - before);
        server.userId = 'u2';
        server.token = 'tok2';
        server.admin = false;
        await t.w.fetch('http://srv/System/Info/Public');
        await until(() => t.w.ServerControlInterface.state().admin === false, 500);
        check('start: signing in as someone else is noticed with the next request: not an administrator, no plan card',
            t.w.ServerControlInterface.state().admin === false && !t.card(), JSON.stringify(t.w.ServerControlInterface.state().admin));
        await shut(t);
    }
    {
        // Signing out, then someone else signing in, in the same tab (jellyfin-web doesn't reload): nothing of the
        // administrator's /Status is kept for them, nor taken from an answer still on its way.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        server.alerts = [{ Key: 'disk:media:Error', Problem: true, Text: 'Low disk: /media has 2 GB left.' }];
        const t = await open({ server });
        await until(() => t.card());
        const state = () => t.w.ServerControlInterface.state();
        const had = !!state().status;
        server.statusDelay = 150;
        t.w.ServerControlInterface.refresh().catch(() => {});
        server.statusDelay = 0;
        server.token = null;
        await t.w.fetch('http://srv/System/Info/Public');
        await wait(30);
        const out = state().status;
        server.userId = 'u2';
        server.token = 'tok2';
        server.admin = false;
        await t.w.fetch('http://srv/System/Info/Public');
        await wait(200);
        check('start: signed out, then someone else signed in: nothing kept of the administrator\'s /Status, nor taken from an answer still on its way',
            had && out === null && state().status === null && state().admin === false && !t.card(), had + ' ' + JSON.stringify(out) + ' ' + JSON.stringify(state().status));
        await shut(t);
    }
    {
        // The administrator signed out and a viewer in before the first answer to who is signed in: that answer, late, is
        // the administrator's, and the viewer still gets the maintenance screen.
        const server = makeServer();
        const t = await open({ server, hash: '#/home' });
        const state = () => t.w.ServerControlInterface.state();
        server.token = 'tok-again'; // the administrator's, asked for afresh and slow
        server.userDelay = 150;
        await t.w.fetch('http://srv/System/Info/Public');
        server.userDelay = 0;
        server.userId = 'u2';
        server.token = 'tok2';
        server.admin = false;
        await t.w.fetch('http://srv/System/Info/Public');
        await until(() => state().admin === false, 500);
        await wait(200);
        const late = state().admin;
        server.maint = maintOn;
        server.refuse = true;
        await t.w.fetch('http://srv/Items');
        await wait(30);
        check('start: an earlier sign-in\'s late answer isn\'t the viewer\'s: no administrator, and the maintenance screen shows', late === false && !!t.doc.getElementById('sciMaintenance'), String(late));
        await shut(t);
    }
    {
        // Going to a page that isn't the dashboard's (home, an item, the video player): the plan card goes.
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server });
        await until(() => t.card());
        t.w.location.hash = '#/home';
        await until(() => !t.card(), 500);
        check('start: going from the dashboard to another page takes the plan card away', !t.card());
        await shut(t);
    }
    {
        // The dashboard's pages and plugins' settings pages only: not a page with such a word further on or in its query.
        const shown = [];
        for (const hash of ['#/search?query=plugins', '#/mypreferencesplayback', '#/dashboard/playback/transcoding', '#/configurationpage?name=Server%20Control%20Interface']) {
            const server = makeServer();
            server.plan = { Mode: 'idle', By: 'admin' };
            const t = await open({ server, hash });
            await wait(30);
            shown.push(!!t.card());
            await shut(t);
        }
        check('start: the plan card on the dashboard\'s and plugins\' pages only (not search for "plugins", not the playback preferences)',
            shown.join() === 'false,false,true,true', shown.join());
    }
    {
        // The metadata manager is one of jellyfin-web's admin routes too (DASHBOARD_APP_PATHS, 12.4's
        // src/apps/dashboard/routes/routes.tsx:14).
        const server = makeServer();
        server.plan = { Mode: 'idle', By: 'admin' };
        const t = await open({ server, hash: '#/metadata' });
        await until(() => t.card(), 500);
        check('start: the plan card on the metadata manager, an admin page too', !!t.card());
        await shut(t);
    }
    {
        // The dashboard's sidebar as jellyfin-web 12.4 draws it (ServerDrawerSection.tsx, PluginDrawerSection.tsx).
        const link = (href, title) => `<a class="MuiListItemButton-root" href="${href}"><span>${title}</span></a>`;
        const page = n => '#/configurationpage?name=' + n;
        const PLUGINS = link('#/dashboard/plugins', 'Plugins') + link(page('Server%20Control%20Interface'), 'Server Control Interface') + link(page('ServerControlSessions'), 'Sessions') +
            link(page('ServerControlHealth'), 'Server health') + link(page('ServerControlLog'), 'Server log') + link(page('ServerControlUpdates'), 'Updates') +
            link(page('ServerControlBackups'), 'Settings backups') + link(page('DogEar'), 'DogEar');
        const HEAD = '<div id="plugins-subheader">Plugins</div>';
        const draw = (t, plugins, home) => {
            const d = t.doc.createElement('div');
            d.className = 'drawer';
            d.innerHTML = `<ul aria-labelledby="server-subheader"><div id="server-subheader">Server</div>${home || '<li>' + link('#/dashboard', 'Dashboard') + '</li>'}<li>${link('#/dashboard/settings', 'General')}</li></ul><ul aria-labelledby="plugins-subheader"><div id="plugins-subheader">Plugins</div>${plugins}</ul>`;
            t.doc.body.appendChild(d);
            return d;
        };
        const said = d => [...d.querySelectorAll('a')].filter(a => a.style.display !== 'none').map(a => a.textContent).join(',');
        const selected = d => [...d.querySelectorAll('.Mui-selected')].map(a => a.textContent).join(',');
        const MOVED = 'Dashboard,Sessions,Server health,Server log,Updates,Settings backups,General,Plugins,Server Control Interface,DogEar';

        const t = await open({ server: makeServer(), hash: '#/dashboard' });
        let d = draw(t, '');
        await wait(20);
        check('sidebar: nothing changed before its list of pages has come', said(d) === 'Dashboard,General');
        d.querySelectorAll('ul')[1].innerHTML = HEAD + PLUGINS;
        await until(() => said(d) === MOVED, 500);
        check('sidebar: the plugin\'s pages beneath Dashboard, its settings and other plugins\' pages under Plugins', said(d) === MOVED, said(d));
        check('sidebar: none of them selected on another page', selected(d) === '');
        t.w.location.hash = '#/configurationpage?name=ServerControlHealth';
        t.doc.body.appendChild(t.doc.createElement('p')); // the page drawn
        await until(() => selected(d) === 'Server health', 500);
        check('sidebar: the page that is open is the one selected', selected(d) === 'Server health', selected(d));
        for (let i = 0; i < 3; i++) { t.doc.body.appendChild(t.doc.createElement('p')); await wait(5); }
        check('sidebar: added once', t.doc.querySelectorAll('#sciMenu').length === 1 && said(d) === MOVED, said(d));
        d.remove();
        d = draw(t, PLUGINS); // the window across a phone's width: another drawer
        await until(() => said(d) === MOVED, 500);
        check('sidebar: drawn again, placed again', said(d) === MOVED && selected(d) === 'Server health', said(d));
        // jellyfin-web gives all of a plugin's links one React key (PluginDrawerSection.tsx:49): when its list changes, React
        // can leave old ones beside the new (another plugin uninstalled), or all but the last (this one uninstalled).
        const list = d.querySelectorAll('ul')[1];
        for (const n of ['Sessions', 'Health', 'Log']) { list.insertAdjacentHTML('beforeend', link(page('ServerControl' + n), 'Left ' + n)); }
        await wait(20);
        check('sidebar: links left over from an older list: each page once', said(d) === MOVED, said(d));
        // Updated under an open tab to a version with a page more: this script knows five, so all stay under Plugins.
        list.insertAdjacentHTML('beforeend', link(page('ServerControlMore'), 'More'));
        await wait(20);
        check('sidebar: a page more than this script knows: every page shows, under Plugins', !t.doc.querySelector('#sciMenu') && /Sessions,Server health,Server log,Updates,Settings backups/.test(said(d)) && /More/.test(said(d)), said(d));
        list.lastElementChild.remove();
        await until(() => said(d) === MOVED, 500);
        const left = [...list.querySelectorAll('a')].pop();
        const was = left.getAttribute('href');
        left.setAttribute('href', page('Another'));
        t.doc.body.appendChild(t.doc.createElement('p'));
        await wait(20);
        check('sidebar: a hidden link React reuses for another page shows again', left.style.display === '', left.outerHTML);
        left.setAttribute('href', was);
        [...list.querySelectorAll('a')].filter(a => /^Left|^Settings backups/.test(a.textContent)).forEach(a => a.remove());
        await wait(20);
        check('sidebar: the plugin uninstalled, all but its last link left over: none of its pages shown', !t.doc.querySelector('#sciMenu') && !/Sessions|Server health|Server log|Updates/.test(said(d)), said(d));
        list.innerHTML = HEAD + PLUGINS;
        await until(() => said(d) === MOVED, 500);
        list.innerHTML = HEAD + link('#/dashboard/plugins', 'Plugins');
        await wait(20);
        check('sidebar: the plugin uninstalled and no link left, its pages go from beneath Dashboard too', said(d) === 'Dashboard,General,Plugins', said(d));
        d.remove();
        t.w.location.hash = '#/home';
        await wait(20);
        d = draw(t, PLUGINS);
        await wait(20);
        check('sidebar: not looked at off the dashboard', !t.doc.querySelector('#sciMenu'));
        t.w.location.hash = '#/dashboard';
        await until(() => said(d) === MOVED, 500);
        check('sidebar: back on the dashboard, placed again', said(d) === MOVED, said(d));
        d.remove();
        d = draw(t, PLUGINS, link('#/dashboard', 'Dashboard'));
        await wait(20);
        check('sidebar: laid out another way, left as it is', !t.doc.querySelector('#sciMenu') && [...d.querySelectorAll('a')].every(a => a.style.display !== 'none'));
        await shut(t);
    }

    check('wraps: in every test window, after all it was made to do, nothing changed but the listed shared functions and its own global',
        unexpectedChanges.length === 0, unexpectedChanges.join(' | '));
});
