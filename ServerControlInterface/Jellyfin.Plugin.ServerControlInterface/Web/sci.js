/*
 * Server Control Interface: the page script, added to jellyfin-web's index.html for every device (it does nothing for
 * anyone but administrators, except show the maintenance screen).
 *
 * - The Restart dialog: the dashboard's Restart button opens it instead of Jellyfin's "Are you sure?". It shows who is
 *   watching, which tasks are running and which plugins wait for the restart, and restarts now, when nobody is
 *   watching, in some minutes with a warning on viewers' screens, or at a time. The Shut down button opens its
 *   shut-down form: what a shutdown stops, whether Jellyfin may start again by itself (in a container it often does),
 *   then Cancel, Restart instead or Shut down. A restart or shutdown request from anywhere else in the web client is
 *   held for the same dialog.
 * - The restart card: a card in the corner follows every restart (whoever started it) through its stages: shutting
 *   down, offline, starting, back. Then it reports how long it took and any plugin that failed to load, and reloads
 *   the page so it runs the server's current scripts; when something plays in it, it offers that instead.
 *
 * - Health alerts: the server checks its health every few minutes, and administrators' dashboard pages say in the
 *   corner when a check turns bad, until it is dismissed on that device or changes.
 * - Maintenance mode: while it is on, the server refuses everyone but administrators (403, marked X-Sci-Maintenance).
 *   A page that gets such an answer shows the maintenance screen with the administrator's message, asks every 10
 *   seconds whether it is over (not while the page is hidden), and then returns to where it was. The sign-in page says
 *   so before anyone tries.
 * - The sidebar: this plugin's pages (its settings apart) beneath Dashboard in the dashboard's own.
 *
 * During a restart the server can't serve anything, so everything here runs in the page from before: the card asks
 * the server's Ping every second, and tells a restarted server from one that never went down by the id each start
 * gets (bootId).
 *
 * Sections:
 * - helpers: escaping, words for times and counts, the server's API, preferences, the latest /Status, the card element.
 * - styles: the card's, the dialog's and the maintenance screen's.
 * - wraps: the browser functions it wraps (XMLHttpRequest, fetch, WebSocket), each once, and their handler tables.
 * - restart requests: holding the web client's restart and shutdown requests for the dialog, the dashboard's two
 *   buttons, and noticing a restart begin.
 * - following a restart.
 *   - its stages: from the server's Ping, until it is back.
 *   - back: the report, the reload, the notification and the sound; leaving the page meanwhile.
 *   - a reload offered: when something plays in this page.
 * - maintenance mode: the maintenance screen, its polling, and the notice on the sign-in page.
 * - the card: the corner card for a restart, a scheduled restart, maintenance mode and the health alerts; sci-status for
 *   the settings page.
 *   - the restart card: a restart's stages, what it says, the clock, and the tab's title.
 *   - its buttons: reload, stay, done, hide, cancel a scheduled restart, turn maintenance mode off, the health alerts'.
 *   - a scheduled restart, maintenance mode and the health alerts: their card on the dashboard's pages, and sci-status.
 * - the dialog: the Restart dialog, and its shut-down form.
 *   - what it shows: what is happening on the server, the choices and what each would do, what follows a shutdown.
 *   - opening it, choosing: the keyboard, a held request cancelled.
 *   - sending: a held request let go, or the plugin's own, and the server's answer.
 * - the sidebar: this plugin's pages beneath Dashboard, on the dashboard's pages.
 * - start: who is signed in (again on each page and sign-in), picking up a restart in progress, waiting for jellyfin-web.
 */
(function () {
    'use strict';
    if (window.ServerControlInterface) {
        return;
    }

    // This runs before jellyfin-web's polyfills (12.4's src/lib/legacy/index.ts), on every engine jellyfin-web supports
    // (its browserslist has Chrome 27, 38 and 47, 12.4's package.json:151-153; webOS 3 TVs run Chrome 38): nothing here
    // needs URL's searchParams (Chrome 51), Object.assign (45) or Element.closest (41), and nothing at load fetch (42)
    // or Promise (32).
    var script = document.currentScript;
    var src = (script && script.src) || '';
    var query = (src || location.href).split('#')[0];
    function param(name) {
        var m = new RegExp('[?&]' + name + '=([^&]*)').exec(query);
        return m && decodeURIComponent(m[1]);
    }
    var OPT = {
        replace: param('replace') !== '0',
        card: param('card') !== '0',
        reload: param('reload') !== '0',
        alerts: param('alerts') === '1',
        maint: param('m') === '1',
        server: (param('s') || '').toLowerCase() // this server's id
    };
    // Timings, in milliseconds; tests shorten them.
    var T = { poll: 1000, reloadIn: 4000, reportFor: 20000, statusEvery: 30000, alertsEvery: 300000, forgetAfter: 86400000, noRestartAfter: 45000, lostCheck: 3000, maintPoll: 10000, answerIn: 10000, quietLook: 1000, readFirst: 1000 };
    for (var timing in window.SCI_TEST_TIMING) {
        T[timing] = window.SCI_TEST_TIMING[timing];
    }
    var at = src.indexOf('ServerControlInterface/');
    var base = at > 0 ? src.slice(0, at) : location.origin + '/';
    var STORE = 'sci-restart';
    var PREFS = 'sci-prefs';
    var MAINT_RETURN = 'sci-maintenance-return'; // '<the refusal's mark> <the page's address>'
    var MARK = 'X-Sci-Maintenance';
    var HEALTH = 'ServerControlHealth'; // the Server health page's name
    var HEALTH_PAGE = '#/configurationpage?name=' + HEALTH;
    var ON_HEALTH = new RegExp('[?&]name=' + HEALTH + '(&|$)');
    var ACTIVE = { stopping: 1, offline: 1, starting: 1 };
    var OUR_TITLE = /^[↻✓⚠] /; // the tab's title while it follows a restart

    var prevFetch = window.fetch;
    // An engine without fetch gets jellyfin-web's (whatwg-fetch, 12.4's src/lib/legacy/index.ts:8) after this script:
    // not wrapped.
    function nativeFetch(url, init) {
        return (prevFetch || window.fetch).call(window, url, init);
    }

    var admin = null; // true, false, or null: not known yet
    var adminFor = null; // the user it was found for
    var knownBoot = null; // the start this page was last told of
    var bootNow = null; // the start the server runs, as last heard
    var status = null; // the latest /Status
    var statusAt = 0; // when it was last asked for, answered or not (the alerts' look every few minutes)
    var statusAsked = 0; // loadStatus's latest request: only its answer is kept
    var statusFloor = 0; // and none to a request up to this one, sent before a sign-in or a sign-out
    var statusTaken = 0; // the request whose answer status holds
    var alertsShown = []; // the keys of the alerts the card shows: Dismiss marks those
    var mon = null; // the restart being followed
    var owed = null; // a restart the page wasn't reloaded after, as something played: its card offers that
    var timer = null; // the restart's: its next look at the server, its reload or its report's end
    var timed = null; // the restart whose report goes after its time
    var ticks = 0; // tick()'s looks so far
    var reloading = false;
    var cardHidden = false;
    var dialog = null;
    var maint = null; // the maintenance screen, while it shows
    var maintWaived = null; // Sign in as an administrator chosen: { token } of the sign-in it was chosen under

    // ---------------------------------------------------------------- helpers

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function duration(seconds) {
        var s = Math.round(seconds);
        if (s < 1) {
            return 'under a second';
        }
        if (s < 60) {
            return s + (s === 1 ? ' second' : ' seconds');
        }
        var m = Math.floor(s / 60);
        s = s % 60;
        return m + ' min' + (s ? ' ' + s + ' s' : '');
    }

    function timeOfDay(date) {
        return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }

    // With the day and date unless it is today.
    function dayTime(date) {
        return timeOfDay(date) + (date.toDateString() !== new Date().toDateString() ? ' on ' + date.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' }) : '');
    }

    function plural(n, one, many) {
        return n + ' ' + (n === 1 ? one : many);
    }

    // A scheduled restart in words, for the card and the dialog: what it waits for from the status given (the dialog's
    // own), or else the shared one.
    function planWords(plan, s) {
        if (!plan) {
            return '';
        }
        if (plan.Missed) {
            return 'Jellyfin didn\'t restart at ' + dayTime(new Date(plan.AtUtc)) + ': the server was asleep then, or its clock was changed.';
        }
        s = s || status;
        if (plan.Mode === 'idle') {
            var watching = s && s.Streams ? s.Streams.length : 0;
            var tasks = s && s.Tasks ? s.Tasks.length : 0;
            var waiting = [];
            if (watching) {
                waiting.push(plural(watching, 'stream', 'streams'));
            }
            if (tasks) {
                waiting.push(plural(tasks, 'task', 'tasks'));
            }
            return 'When nobody is watching' + (waiting.length ? ' (waiting for ' + waiting.join(' and ') + ')' : ' (about to restart)');
        }
        var when = new Date(plan.AtUtc);
        var minutes = Math.max(0, Math.round((when - Date.now()) / 60000));
        return (plan.Mode === 'countdown' ? 'In ' + plural(minutes, 'minute', 'minutes') + ', at ' : 'At ') + timeOfDay(when) +
            (when.toDateString() !== new Date().toDateString() ? ' tomorrow' : '');
    }

    function client() {
        return window.ApiClient || null;
    }

    function token() {
        var c = client();
        try {
            return c && typeof c.accessToken === 'function' ? c.accessToken() : null;
        } catch (e) {
            return null;
        }
    }

    // Given up after a while, its body too: a connection nothing answers on (a server gone without closing it, a network
    // that drops everything) fails only after minutes, or never, and what waits for it (the card, the maintenance screen,
    // the dialog) would stand still. A read is stopped then; a change isn't, as it may be made all the same, and is told
    // as one without an answer (sendFailed).
    function ask(path, init) {
        return new Promise(function (resolve, reject) {
            var stop = window.AbortController && (init.method || 'GET') === 'GET' ? new AbortController() : null;
            var late = setTimeout(function () {
                reject(new Error('no answer'));
                if (stop) {
                    stop.abort(); // or each such look would hold one of the browser's few connections to the server
                }
            }, T.answerIn);
            init.signal = stop ? stop.signal : undefined;
            nativeFetch(base + path, init).then(function (r) {
                var body = r.json();
                var whole = function () {
                    r.json = function () { return body; };
                    resolve(r);
                };
                return body.then(whole, whole); // no JSON in it (a proxy's page, a 204): whoever reads it hears so
            }).then(null, reject).then(function () {
                clearTimeout(late);
            });
        });
    }

    // One that carries no sign-in: answered whatever became of the page's.
    function get(path) {
        return ask(path, { cache: 'no-store' });
    }

    function api(path, options) {
        options = options || {};
        var headers = { Accept: 'application/json' };
        var t = elsewhere() ? null : token();
        if (t) {
            headers.Authorization = 'MediaBrowser Token="' + t + '"';
        }
        if (options.body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        return ask(path, {
            method: options.method || 'GET',
            headers: headers,
            cache: 'no-store',
            body: options.body === undefined ? undefined : JSON.stringify(options.body)
        });
    }

    function json(response) {
        if (!response.ok) {
            var error = new Error('HTTP ' + response.status);
            error.status = response.status;
            error.response = response;
            throw error;
        }
        return response.status === 204 ? null : response.json();
    }

    function prefs() {
        try {
            return JSON.parse(localStorage.getItem(PREFS)) || {};
        } catch (e) {
            return {};
        }
    }

    function savePrefs(p) {
        try {
            localStorage.setItem(PREFS, JSON.stringify(p));
        } catch (e) { /* private mode: not kept */ }
    }

    // jellyfin-web's admin routes (12.4's src/apps/dashboard/routes/routes.tsx:12), not such a word in another page's
    // name or query.
    function onAdminPage() {
        return /^#!?\/(dashboard|metadata|configurationpage)\b/i.test(location.hash);
    }

    // This server (the script's), not another that jellyfin-web is connected to (multiserver); ws: read as http:. In any
    // case, as Jellyfin takes its base URL. Also at the address jellyfin-web found it under: its local one, say, on a page
    // opened at its public one (12.4's src/lib/jellyfin-apiclient/connectionManager.js:481-489). Another server's address may
    // begin with this one's (http://host/ and http://host/b/): what is under it is that one's. By the address, not by who
    // is signed in: this server's connection opens while the client is still the one left (connectionManager.js:612).
    function ours(url) {
        var whole = function (address) { // one way of writing it: http://srv:80 is http://srv
            return new URL(address, location.href).href.replace(/^ws/, 'http').toLowerCase();
        };
        var asked = whole(url);
        var here = whole(base);
        var other = elsewhere();
        var theirs = OPT.server && signedInServer() ? whole(client().serverAddress().replace(/\/*$/, '/')) : ''; // the client's server
        if (theirs && asked.indexOf(theirs) === 0 && (!other || theirs.length > here.length)) {
            return !other;
        }
        return asked.indexOf(here) === 0;
    }

    // The id of the server jellyfin-web's client is for, or '' while it has none.
    function signedInServer() {
        try {
            return client().serverId().toLowerCase();
        } catch (e) {
            return '';
        }
    }

    // Signed in to another server (multiserver): its administrator, and its token, are nothing to this one. By its id: one
    // server can have two addresses.
    function elsewhere() {
        var id = signedInServer();
        return !!(id && OPT.server) && id !== OPT.server;
    }

    // Element.closest by hand (an engine without it: see the top).
    function closest(el, selector) {
        for (; el && el.nodeType === 1; el = el.parentNode) {
            if ((el.matches || el.webkitMatchesSelector).call(el, selector)) {
                return el;
            }
        }
        return null;
    }

    function following() {
        return !!(mon && ACTIVE[mon.phase]);
    }

    // The start the server runs. Another than the one known is a restart this page missed (the computer asleep), told now.
    // Not over a dialog opened since (the card's end closes it and reloads the page): by the first look after it closes.
    function sawBoot(id) {
        if (!id || following()) {
            return;
        }
        bootNow = id;
        if (knownBoot && id !== knownBoot) {
            if (dialog && (!dialog.status || dialog.status.BootId === id)) {
                return;
            }
            follow('lost', knownBoot);
        }
        if (!following()) {
            knownBoot = id; // with the card off, say
        }
    }

    // The answer to a request older than the latest, or sent before a change made here, is its caller's only: it would
    // undo what is newer (bring back a plan just cancelled until the next look, or another sign-in's state).
    function loadStatus() {
        statusAt = Date.now();
        var mine = ++statusAsked;
        return api('ServerControlInterface/Status').then(json).then(function (s) {
            if (mine === statusAsked && mine > statusFloor) {
                status = s;
                statusTaken = mine;
                forgetAlerts(s && s.Alerts);
                sawBoot(s && s.BootId);
                renderPlan();
            }
            return s;
        });
    }

    // A change made here, shown before the next look: in a copy, so a status taken with state() stays as it was then.
    function amendStatus(name, value) {
        if (status) {
            var next = {};
            Object.keys(status).forEach(function (k) { next[k] = status[k]; });
            next[name] = value;
            status = next;
        }
    }

    function maintenanceOn() {
        return status && status.Maintenance && status.Maintenance.On ? status.Maintenance : null;
    }

    function cardEl() {
        var el = document.getElementById('sciCard');
        if (!el) {
            addStyle();
            el = document.createElement('div');
            el.id = 'sciCard';
            el.className = 'sciCard';
            el.setAttribute('role', 'status');
            el.setAttribute('aria-live', 'polite');
            el.addEventListener('click', onCardClick);
            document.body.appendChild(el);
        }
        var bar = document.querySelector('.nowPlayingBar');
        el.classList.toggle('sciAbovePlayer', !!(bar && !bar.classList.contains('hide') && bar.offsetParent !== null));
        return el;
    }

    // No control has the focus: the one that had it is gone, or was disabled.
    function focusLost() {
        var a = document.activeElement;
        return !a || a === document.body;
    }

    // The card is a live region: rewritten only when what it says changes (a screen reader reads each).
    function fill(el, html) {
        if (el.sciHtml !== html) {
            el.innerHTML = html;
            el.sciHtml = html;
        }
    }

    // ---------------------------------------------------------------- styles

    // The card, the dialog and the maintenance screen.
    function addStyle() {
        if (document.getElementById('sciStyle')) {
            return;
        }
        var style = document.createElement('style');
        style.id = 'sciStyle';
        style.textContent = plainFirst([
            '.sciCard{position:fixed;right:1em;bottom:calc(1em + env(safe-area-inset-bottom,0px));z-index:1250;width:22em;max-width:calc(100vw - 2em);box-sizing:border-box;padding:.9em 1em;border-radius:8px;',
            'background:var(--jf-palette-background-paper,#202020);color:var(--jf-palette-text-primary,#fff);border:1px solid var(--jf-palette-divider,rgba(255,255,255,.12));box-shadow:0 4px 18px rgba(0,0,0,.35);font-size:.95em;line-height:1.4}',
            '.sciCard.sciAbovePlayer{bottom:calc(6.5em + env(safe-area-inset-bottom,0px))}',
            '.sciHead{display:flex;align-items:center;gap:.5em}',
            '.sciHead b{flex:1;font-weight:600}',
            '.sciTime{font-variant-numeric:tabular-nums;color:var(--jf-palette-text-secondary,rgba(255,255,255,.7))}',
            '.sciDot{width:.55em;height:.55em;border-radius:50%;flex:none;background:var(--jf-palette-warning-main,#f2b01e)}',
            '.sciDot.sciOk{background:var(--jf-palette-success-main,#4caf50)}.sciDot.sciBad{background:var(--jf-palette-error-light,#f44336)}',
            '.sciClose{background:none;border:0;color:inherit;font-size:1.3em;line-height:1;cursor:pointer;padding:0 .2em;opacity:.7}',
            '.sciSteps{display:flex;gap:.3em;list-style:none;margin:.7em 0 .2em;padding:0;font-size:.85em}',
            '.sciSteps li{flex:1;padding-top:.35em;border-top:3px solid var(--jf-palette-divider,rgba(255,255,255,.12));color:var(--jf-palette-text-secondary,rgba(255,255,255,.7))}',
            '.sciSteps li.sciDone{border-color:var(--jf-palette-primary-main,#00a4dc)}',
            '.sciSteps li.sciNow{border-color:var(--jf-palette-warning-main,#f2b01e);color:var(--jf-palette-text-primary,#fff);font-weight:600}',
            '.sciDetail{margin-top:.5em}.sciDetail p{margin:.35em 0}.sciDetail ul{margin:.3em 0;padding-left:1.2em}',
            '.sciMuted{color:var(--jf-palette-text-secondary,rgba(255,255,255,.7))}',
            '.sciError{color:var(--jf-palette-error-light,#f44336)}',
            '.sciActions{display:flex;flex-wrap:wrap;gap:.5em;margin-top:.7em;justify-content:flex-end}',
            '.sciButton{font:inherit;cursor:pointer;border-radius:4px;padding:.45em .9em;border:1px solid var(--jf-palette-divider,rgba(255,255,255,.12));background:transparent;color:inherit}',
            '.sciButton.sciPrimary{background:var(--jf-palette-primary-main,#00a4dc);border-color:transparent;color:var(--jf-palette-primary-contrastText,#fff)}',
            '.sciButton:disabled{opacity:.6;cursor:default}',
            '.sciBackdrop{position:fixed;top:0;right:0;bottom:0;left:0;z-index:1300;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:1em}',
            '.sciDialog{width:34em;max-width:100%;max-height:calc(100vh - 2em);overflow:auto;box-sizing:border-box;padding:1.2em 1.4em;border-radius:8px;',
            'background:var(--jf-palette-background-paper,#202020);color:var(--jf-palette-text-primary,#fff);line-height:1.4}',
            '.sciDialog h2{margin:0 0 .6em;font-size:1.4em;font-weight:600}',
            '.sciDialog h3{margin:1em 0 .4em;font-size:1em;font-weight:600}',
            '.sciNow ul{margin:.2em 0;padding-left:1.2em}',
            '.sciOption{display:flex;gap:.7em;align-items:flex-start;padding:.55em .4em;border-radius:4px;cursor:pointer}',
            '.sciOption:hover,.sciOption:focus-visible{background:var(--jf-palette-action-hover,rgba(255,255,255,.08));outline:none}',
            '.sciOption .material-icons{flex:none;font-size:1.4em;color:var(--jf-palette-text-secondary,rgba(255,255,255,.7))}',
            '.sciOption[aria-checked="true"] .material-icons{color:var(--jf-palette-primary-main,#00a4dc)}',
            '.sciOption .sciOptionText{flex:1}',
            '.sciOption .sciMuted{font-size:.9em}',
            '.sciField{display:block;margin:.4em 0 0}',
            '.sciDialog [hidden]{display:none!important}',
            '.sciField input,.sciField textarea{font:inherit;color:inherit;background:var(--jf-palette-background-default,#101010);border:1px solid var(--jf-palette-divider,rgba(255,255,255,.12));border-radius:4px;padding:.35em .5em;box-sizing:border-box}',
            '.sciField textarea{width:100%;min-height:3.5em;resize:vertical}',
            '.sciField input[type=number]{width:5em}',
            '.sciCheck{display:flex;gap:.5em;align-items:flex-start;margin-top:1em;cursor:pointer}',
            '.sciSecond{margin-top:.9em}',
            '.sciMaintaining .docspinner{display:none!important}',
            '.sciMaintenance{z-index:10000000;background:var(--jf-palette-background-default,#101010)}',
            '.sciMaintenance .sciDialog{border:1px solid var(--jf-palette-divider,rgba(255,255,255,.12))}',
            '.sciMaintenance .sciDialog:focus{outline:none}',
            '@media (max-width:40em){.sciCard{right:.5em;left:.5em;width:auto;max-width:none}}'
        ].join(''));
        (document.head || document.documentElement).appendChild(style);
    }

    // An older engine (jellyfin-web still supports Chrome 38) drops a declaration with var() (Chrome 49) or env() (Chrome
    // 69) whole: the card would have no background or no place, the maintenance screen no background. Each is written
    // first with the fallbacks in place of var() and env(), then as it is, which a newer engine takes.
    function plainFirst(css) {
        return css.replace(/([\w-]+):([^;{}]*\b(?:var|env)\([^;{}]*)/g, function (all, property, value) {
            return property + ':' + value.replace(/\b(?:var|env)\([\w-]+,((?:[^()]|\([^()]*\))*)\)/g, '$1') + ';' + all;
        });
    }

    // ---------------------------------------------------------------- wraps

    // The browser functions this script wraps, each once, here: XMLHttpRequest's open and send (jellyfin-web's SDK,
    // axios, sends with it), fetch (its older ApiClient) and WebSocket (its live connection). sci.test.js's WRAPS is the
    // list. A wrapper calls the function it found (the browser's, or another plugin's wrapper) and does nothing itself:
    // the sections add handlers to its table. A handler's failure never reaches the page's request.
    //
    // REQUEST_HANDLERS, for every request sent with XMLHttpRequest or fetch, each with either or both of:
    //   hold(request): to take it over, returns function (held), which later calls held.proceed() to let it go or
    //     held.cancel(what) to cancel it (what: 'Restart' or 'Shutdown', for the page's AbortError). The first handler that takes it has it; if that function fails before either, the
    //     request goes as if never held.
    //   answered(request, status, header): its answer; header(name) gives a header of it.
    // request: { method, url }.
    var REQUEST_HANDLERS = [];
    // SOCKET_HANDLERS: function (ws, url), for every WebSocket opened.
    var SOCKET_HANDLERS = [];

    function holderOf(request) {
        for (var i = 0; i < REQUEST_HANDLERS.length; i++) {
            var hold = null;
            try {
                hold = REQUEST_HANDLERS[i].hold ? REQUEST_HANDLERS[i].hold(request) : null;
            } catch (e) { /* never in the way of the request */ }
            if (hold) {
                return hold;
            }
        }
        return null;
    }

    // Takes a request over, or says it couldn't (the request then goes as asked). Once the holder has let it go or
    // cancelled it, the request is the holder's, even if the holder then fails: it is never sent twice, or after a cancel.
    function heldBy(hold, held) {
        var acted = false;
        function acting(f) {
            return function (what) {
                acted = true;
                return f(what);
            };
        }
        try {
            hold({ proceed: acting(held.proceed), cancel: acting(held.cancel) });
            return true;
        } catch (e) {
            return acted;
        }
    }

    function requestAnswered(request, status, header) {
        for (var i = 0; i < REQUEST_HANDLERS.length; i++) {
            try {
                if (REQUEST_HANDLERS[i].answered) {
                    REQUEST_HANDLERS[i].answered(request, status, header);
                }
            } catch (e) { /* never in the way of the request */ }
        }
    }

    if (window.XMLHttpRequest) {
        var XP = window.XMLHttpRequest.prototype;
        var openXhr = XP.open;
        var sendXhr = XP.send;
        XP.open = function (method, url) {
            this.__sciRequest = { method: method, url: url };
            return openXhr.apply(this, arguments);
        };
        XP.send = function () {
            var xhr = this;
            var args = arguments;
            // One listener for the object's life: an object opened and sent again answers for its latest request.
            if (!xhr.__sciListening) {
                xhr.__sciListening = true;
                xhr.addEventListener('load', function () {
                    requestAnswered(xhr.__sciRequest || {}, xhr.status, function (name) { return xhr.getResponseHeader(name); });
                });
            }
            var hold = holderOf(xhr.__sciRequest || {});
            if (hold && heldBy(hold, {
                proceed: function () {
                    sendXhr.apply(xhr, args);
                },
                cancel: function () {
                    // abort() on a request never sent fires nothing (XHR spec, abort() step 2), so the page's code
                    // (axios rejects from onabort) would wait for ever: it hears the abort and loadend a sent one gives.
                    try {
                        xhr.abort();
                    } finally {
                        ['abort', 'loadend'].forEach(function (type) {
                            xhr.dispatchEvent(typeof ProgressEvent === 'function' ? new ProgressEvent(type) : new Event(type));
                        });
                    }
                }
            })) {
                return undefined;
            }
            return sendXhr.apply(xhr, args);
        };
    }

    if (prevFetch) {
        window.fetch = function (input, init) {
            var self = this;
            var args = arguments;
            var request = {
                method: (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET',
                url: typeof input === 'string' ? input : input && (input.url || String(input))
            };
            var send = function () {
                var p = prevFetch.apply(self, args);
                if (p && typeof p.then === 'function') {
                    p.then(function (r) {
                        requestAnswered(request, r && r.status, function (name) {
                            return r && r.headers && typeof r.headers.get === 'function' ? r.headers.get(name) : null;
                        });
                    }, function () { /* the caller sees it */ });
                }
                return p;
            };
            var hold = holderOf(request);
            if (!hold) {
                return send();
            }
            return new Promise(function (resolve, reject) {
                var held = heldBy(hold, {
                    proceed: function () {
                        resolve(send());
                    },
                    cancel: function (what) {
                        var e;
                        var words = what + ' cancelled';
                        try {
                            e = new DOMException(words, 'AbortError');
                        } catch (x) {
                            e = new Error(words);
                        }
                        reject(e);
                    }
                });
                if (!held) {
                    resolve(send());
                }
            });
        };
    }

    if (window.WebSocket) {
        var NativeSocket = window.WebSocket;
        var Socket = function (url, protocols) {
            var ws = arguments.length > 1 ? new NativeSocket(url, protocols) : new NativeSocket(url);
            SOCKET_HANDLERS.forEach(function (h) {
                try {
                    h(ws, url);
                } catch (e) { /* never in the way of the connection */ }
            });
            return ws;
        };
        Socket.prototype = NativeSocket.prototype;
        ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) {
            Socket[k] = NativeSocket[k];
        });
        window.WebSocket = Socket;
    }

    // ---------------------------------------------------------------- restart requests

    // 'restart' or 'shutdown' for a request asking for one, else null.
    function requestKind(method, url) {
        var m = /^post$/i.test(method || '') && /\/System\/(Restart|Shutdown)$/i.exec(String(url || '').split('?')[0]);
        return m && ours(url) ? m[1].toLowerCase() : null;
    }

    // A restart or shutdown asked for from anywhere in the web client: held for the dialog (the Restart dialog or its
    // shut-down form), and followed once the server accepts it.
    REQUEST_HANDLERS.push({
        hold: function (request) {
            var kind = OPT.replace && admin !== false && requestKind(request.method, request.url);
            return kind ? function (held) {
                openDialog(held, null, kind);
            } : null;
        },
        answered: function (request, status) {
            if (admin === false || !(status >= 200 && status < 300)) {
                return; // no dialog held nor card shown, or no success (another script's fetch may answer with none)
            }
            var kind = requestKind(request.method, request.url);
            if (kind) {
                follow(kind);
            }
        }
    });

    // The dashboard's Restart and Shut down buttons: Jellyfin's Material icons mark them in every language
    // (ServerInfoWidget.tsx v12.4:87-107). Taken before Jellyfin's own handler (React listens at its root, below the
    // window), so only this dialog opens.
    window.addEventListener('click', function (e) {
        if (!OPT.replace || admin === false) {
            return;
        }
        var button = closest(e.target, 'button');
        var kind = button && (button.querySelector('svg[data-testid="RestartAltIcon"]') ? 'restart'
            : button.querySelector('svg[data-testid="PowerSettingsNewIcon"]') ? 'shutdown' : null);
        if (!kind) {
            return;
        }
        if (!tryOpenDialog(null, kind)) {
            return; // the dialog couldn't open: Jellyfin's own confirm takes the click
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
    }, true);

    // jellyfin-web's live connection: the server says when it restarts or shuts down, whoever asked.
    SOCKET_HANDLERS.push(function (ws, url) {
        if (/\/socket(\?|$)/i.test(String(url)) && ours(url)) {
            watchSocket(ws);
        }
    });

    function watchSocket(ws) {
        ws.addEventListener('message', function (ev) {
            if (typeof ev.data !== 'string' || !/"Server(Restarting|ShuttingDown)"/.test(ev.data)) {
                return; // most messages (sessions, every few seconds on the dashboard) aren't parsed
            }
            var m;
            try {
                m = JSON.parse(ev.data);
            } catch (e) {
                return;
            }
            if (m.MessageType === 'ServerRestarting') {
                follow('restart');
            } else if (m.MessageType === 'ServerShuttingDown') {
                follow('shutdown');
            }
        });
        ws.addEventListener('close', function () {
            if (!following() && !reloading) {
                setTimeout(checkLost, T.lostCheck);
            }
        });
    }

    // The connection closed with no word from the server: follow it only if the server has really gone.
    function checkLost() {
        if (following() || admin !== true) {
            return;
        }
        look().then(function (answer) {
            // Up without the plugin that was there, or a start not ready yet: another start too (as sawBoot finds one).
            if (answer === 'offline' || answer === 'starting'
                || (answer && (answer.without ? knownBoot : answer.ready === false && answer.bootId !== knownBoot))) {
                follow('lost');
            } else if (answer) {
                sawBoot(answer.bootId);
            }
        });
    }

    // ---------------------------------------------------------------- following a restart

    // -------------------------------- its stages

    // from: the start it began from, when that isn't the one running now (sawBoot's: over already).
    function follow(kind, from) {
        // A restart or shutdown under way: a held request has nothing left to decide, with the card or without. Not a
        // dropped connection, which may be no restart (a moment without Wi-Fi): the dialog and the request it holds stay.
        if (kind !== 'lost') {
            closeDialog(true);
        }
        if (!OPT.card) {
            return;
        }
        if (mon && ACTIVE[mon.phase]) {
            if (mon.kind === 'lost' && kind !== 'lost') {
                mon.kind = kind; // the server said why after all
                save();
                render();
            }
            return;
        }
        // Asked first, at load: the server may already be gone. On an admin page, assume an administrator.
        if (admin === false || (admin === null && !onAdminPage())) {
            return;
        }
        var typical = status && status.TypicalSeconds;
        mon = {
            kind: kind,
            startedAt: Date.now(),
            oldBoot: from || bootNow,
            phase: kind === 'lost' ? 'offline' : 'stopping',
            wentDown: kind === 'lost',
            typical: typical || null,
            waiting: status && status.WaitingPlugins ? status.WaitingPlugins.map(function (p) { return p.Name + ' ' + p.Version; }) : [],
            title: mon && OUR_TITLE.test(document.title) ? mon.title : document.title // the page's, not a finished restart's
        };
        cardHidden = false;
        save();
        render();
        tick();
    }

    // The report of a reload offered is kept once its card has gone by itself: a reload by hand soon after shows it.
    function save() {
        var kept = mon || owed;
        try {
            if (kept) {
                sessionStorage.setItem(STORE, JSON.stringify(kept));
            } else {
                sessionStorage.removeItem(STORE);
            }
        } catch (e) { /* not kept */ }
    }

    // What the server says of itself: its Ping's answer ({ bootId, ready }); { ready, without } when it is up without this
    // plugin (removed, or it failed to load); 'starting', 'offline', or null for an answer that says neither (a proxy's
    // own sign-in, say).
    function look() {
        return get('ServerControlInterface/Ping?t=' + Date.now()).then(function (r) {
            if (r.status !== 404) {
                return r.ok ? r.json().then(null, function () { return null; }) : notUp(r);
            }
            return get('System/Info/Public').then(function (p) { // Jellyfin's own answer decides
                return p.ok ? { bootId: null, ready: true, without: true } : notUp(p);
            });
        }).then(null, function () {
            return 'offline';
        });
    }

    // A 503 is Jellyfin's own while it starts, or a reverse proxy's with Jellyfin gone. Its startup page's says when to try
    // again (12.4's Jellyfin.Server/ServerSetupApp/SetupServer.cs:176-199); the one after that, until it is ready, doesn't
    // (Jellyfin.Api/Middleware/ServerStartupMessageMiddleware.cs:46): believed once it is known to be starting. A 404 for
    // Jellyfin's own page too, or any other 5xx, is a proxy with nothing behind it.
    function notUp(r) {
        if (r.status === 503 && (r.headers.get('Retry-After') || (mon && mon.phase === 'starting'))) {
            return 'starting';
        }
        return r.status === 404 || r.status >= 500 ? 'offline' : null;
    }

    function tick() {
        clearTimeout(timer);
        if (!mon || !ACTIVE[mon.phase]) {
            return;
        }
        // Only the latest look's answer counts: one sent before (the tab shown while it was out) would undo it.
        var asked = mon;
        var n = ++ticks;
        var stale = function () {
            return asked !== mon || n !== ticks;
        };
        look().then(function (answer) {
            if (stale()) {
                return;
            }
            if (answer && typeof answer === 'object') {
                answered(answer);
            } else {
                mon.wentDown = mon.seenDown = true;
                mon.phase = answer || 'offline';
            }
            save();
            render();
            if (ACTIVE[mon.phase]) {
                timer = setTimeout(tick, longGone() ? 10 * T.poll : T.poll);
            }
        });
    }

    // Down over 5 minutes (in a crash loop, say).
    function longGone() {
        return mon.phase !== 'stopping' && Date.now() - mon.startedAt > 3e5;
    }

    function answered(ping) {
        var old = mon.oldBoot || mon.firstSeen;
        var known = ping.bootId && old;
        // The same start; or, for a dropped connection, no start to compare and never seen starting: not a restart.
        if (known ? ping.bootId === old : mon.kind === 'lost' && ping.bootId && ping.ready && mon.phase === 'offline') {
            if (mon.kind === 'lost') {
                // The connection dropped, the server didn't.
                mon.phase = 'reconnected';
                setTimeout(dismissIf(mon), 3000);
                sawBoot(ping.bootId); // may tell a restart missed before, on a card of its own
            } else {
                // A restart or shutdown not under way yet: a look that failed meanwhile was the connection's.
                mon.wentDown = false;
                mon.phase = 'stopping';
                giveUp();
            }
            return;
        }
        if (!ping.ready) {
            if (mon.kind === 'lost') {
                // The plugin's own "not ready", from a new start (a proxy's bare 503 proves nothing): the dropped
                // connection was a restart after all, followed as one from here; the dialog follow() left goes, once.
                mon.kind = 'restart';
                closeDialog(true);
            }
            mon.wentDown = true;
            mon.phase = 'starting';
            return;
        }
        if (!known && !mon.wentDown && !(ping.without && old)) {
            // No ids to compare (its first start unknown) and never seen down: still stopping. Not when the server is up
            // without the plugin: the start followed had it (its id is known), so this is another one, seen down or not (the
            // computer asleep meanwhile). The one answering is known from here on: a look that fails while it stops is no restart.
            mon.firstSeen = mon.firstSeen || ping.bootId;
            giveUp();
            return;
        }
        back(ping);
    }

    // Asked for long enough ago: it isn't coming, or, with no start to compare, may have been and gone between two looks.
    function giveUp() {
        if (Date.now() - mon.startedAt > T.noRestartAfter) {
            // A hidden card shows again (as for back) to say so: its Done ends the restart followed.
            mon.phase = 'norestart';
            cardHidden = false;
        }
    }

    function dismissIf(which) {
        return function () {
            if (mon === which) {
                dismiss();
            }
        };
    }

    // A finished restart's card names plugins: only an administrator's to see.
    function dropReport() {
        owed = null;
        save();
        if (mon && !following()) {
            dismiss();
        }
    }

    function dropUnlessAdmin(isAdmin) {
        if (isAdmin === false) { // null: not known yet
            dropReport();
        }
    }

    // The restart's card goes: the tab's title is the page's again, and the card hidden under it (a plan's) can show.
    function dismiss() {
        if (mon) {
            restoreTitle(mon);
            mon = null;
            save();
        }
        cardHidden = false;
        render();
    }

    // Closed by hand: the reload it offered is answered too (not one offered for an earlier restart).
    function closeReport() {
        if (owed === mon) {
            owed = null;
        }
        dismiss();
    }

    // -------------------------------- back

    function back(ping) {
        owed = null; // an earlier restart's reload: this one's, or its offer, does for both
        mon.phase = 'back';
        mon.backAt = Date.now();
        // Not of a restart noticed only once it was over.
        mon.seconds = mon.kind === 'lost' && !mon.seenDown ? null : (mon.backAt - mon.startedAt) / 1000;
        mon.newBoot = ping.bootId || null;
        mon.without = !!ping.without;
        knownBoot = bootNow = ping.bootId || null; // none without this plugin: the next start isn't told from this one
        cardHidden = false; // a hidden card shows again: the reload's countdown, with Stay, or the report
        if (mon.kind === 'lost') {
            // A dropped connection that was a restart after all: the dialog follow() left goes, as for one announced.
            closeDialog(true);
        }
        notify();
        var which = mon;
        readReport(which).then(function () {
            if (mon !== which) {
                return;
            }
            // Not without this plugin: the page loaded again wouldn't have this script, and what the card says would go.
            if (OPT.reload && !which.without) {
                reloadSoon(which);
            } else {
                showReport(which);
            }
        });
    }

    // The report: the server's own measure of the restart, and what it loaded.
    function readReport(which) {
        return (which.without ? Promise.reject(new Error('no plugin')) : whenSignedIn().then(loadStatus)).then(function (s) {
            var latest = s.History && s.History[0];
            // The newest entry, once it is this start's: noted only when the server has read its plugin list
            // (RestartService.NoteStart), after it says it is ready.
            if (latest && latest.Kind !== 'first' && latest.ReadyUtc === s.ReadyUtc) {
                var before = Date.parse(latest.ReadyUtc) <= which.startedAt - 60000;
                if (before ? which.kind === 'lost' : latest.Seconds > 15 * 60) {
                    // When, not how long. It restarted before this page lost it (a computer asleep meanwhile); or its stop
                    // was over 15 minutes before (RestartHistory.LongestRestart): maybe an earlier one's, the plugin off
                    // since, and maybe this page noticed late, so neither time is sure.
                    which.seconds = null;
                    which.readyAt = latest.ReadyUtc;
                } else if (!before && latest.Seconds != null) {
                    which.seconds = latest.Seconds;
                }
            }
            which.failed = (s.FailedPlugins || []).map(function (p) { return p.Name + ' ' + p.Version; });
            which.stillWaiting = (s.WaitingPlugins || []).map(function (p) { return p.Name + ' ' + p.Version; });
        }).then(null, function () {
            which.failed = null; // not known: nothing said about the plugins
            which.stillWaiting = [];
        });
    }

    // A page loaded during the restart has jellyfin-web's sign-in only some time after this script: waited for, not for
    // ever (signed out, or jellyfin-web gave up on the server that was gone; the page's reload may then have it).
    function whenSignedIn() {
        return new Promise(function (resolve, reject) {
            var left = 20;
            (function wait() {
                if (token() && !elsewhere()) {
                    resolve();
                } else if (!left--) {
                    reject(new Error('not signed in'));
                } else {
                    setTimeout(wait, T.poll);
                }
            })();
        });
    }

    function reloadNow() {
        if (mon) {
            mon.phase = 'report';
            mon.reloadAt = null;
            keepReport(); // it shows after the reload however late an offered one comes
            restoreTitle(mon);
            mon = owed = null; // the next page's now: this one's timers go on until the server answers, and change nothing
            render();
        }
        reloading = true;
        location.reload();
    }

    // After the reload (or with reloading off, or offered): the report stays a while, longer if something needs a look.
    // Not longer with a reload offered: it may be over a film, and comes again.
    function showReport(which) {
        clearTimeout(timer); // the countdown's, or an earlier report's
        which.phase = 'report';
        which.reloadAt = null;
        save();
        render();
        if (owed === which || (!which.without && !(which.failed && which.failed.length) && !(which.stillWaiting && which.stillWaiting.length))) {
            timeReport(which);
        }
    }

    // Its time doesn't count in a hidden tab: it starts once the tab is shown. Nor behind one of jellyfin-web's readers,
    // which cover the page: it starts once the reader is closed. Counted in looks, not by the clock, which jumps as a
    // computer wakes from sleep.
    function timeReport(which) {
        var left = T.reportFor;
        clearTimeout(timer);
        timed = which;
        (function next() {
            timer = setTimeout(function () {
                if (document.hidden || mon !== which) {
                    return;
                }
                left = readerOpen() ? T.reportFor : left - T.poll;
                if (left > 0) {
                    next();
                } else {
                    which.backAt = Date.now(); // kept a while from now (resume)
                    dismiss();
                }
            }, T.poll);
        })();
    }

    // Each reader is a dialog that goes once closed (12.4's src/plugins/bookPlayer/plugin.js:286-300, and comicsPlayer's and
    // pdfPlayer's alike).
    function readerOpen() {
        return document.querySelector('#bookPlayer,#comicsPlayer,#pdfPlayer');
    }

    function notify() {
        var p = prefs();
        if (!p.notify || !document.hidden) {
            return;
        }
        var shut = mon && mon.kind === 'shutdown';
        try {
            if (window.Notification && Notification.permission === 'granted') {
                new Notification(shut ? 'Jellyfin started again' : 'Jellyfin is back',
                    { body: shut ? 'It started again after shutting down.' : 'The restart has finished.', tag: 'sci-restart' });
            }
        } catch (e) { /* not on this browser */ }
        try {
            var Ctx = window.AudioContext || window.webkitAudioContext;
            if (Ctx) {
                var ctx = new Ctx();
                [660, 880].forEach(function (f, i) {
                    var o = ctx.createOscillator();
                    var g = ctx.createGain();
                    o.frequency.value = f;
                    g.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.18);
                    g.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + i * 0.18 + 0.02);
                    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.18 + 0.16);
                    o.connect(g);
                    g.connect(ctx.destination);
                    o.start(ctx.currentTime + i * 0.18);
                    o.stop(ctx.currentTime + i * 0.18 + 0.17);
                });
                // Closed even if it never started (suspended outside a click): not one more for the page's life.
                setTimeout(function () {
                    if (ctx.close) {
                        ctx.close();
                    }
                }, 1000);
            }
        } catch (e) { /* no sound */ }
    }

    // A reload or a closed tab during a restart: the browser asks first. Jellyfin can't show the page until it's back.
    // Not for a dropped connection, a server stopped or one gone for long: it may never be back.
    window.addEventListener('beforeunload', function (e) {
        if (mon && ACTIVE[mon.phase] && mon.kind !== 'lost' && !(mon.kind === 'shutdown' && mon.phase === 'offline') && !longGone() && !reloading) {
            e.preventDefault();
            e.returnValue = '';
            return '';
        }
        return undefined;
    });

    // A report still showing as the page goes (reloaded by hand) is kept a while from now (resume), however long it waited
    // behind a reader, in a hidden tab or through the computer's sleep. As its tab is hidden too: a phone can throw such a
    // page out without a pagehide.
    function keepReport() {
        if (mon && mon.phase === 'report') {
            mon.backAt = Date.now();
            save();
        }
    }
    window.addEventListener('pagehide', keepReport);
    document.addEventListener('visibilitychange', keepReport);

    // A background tab's timers slow down: look again the moment it is shown.
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden && mon && ACTIVE[mon.phase]) {
            tick();
        } else if (!document.hidden && mon && mon === timed) {
            timeReport(mon);
        }
    });

    // -------------------------------- a reload offered

    // Players go on through a restart from what they have loaded, so the reload would be what stops them. Whether a
    // reload would stop something here: a player with an item loaded, playing or paused (jellyfin-web's own and DogEar's
    // take their element's source away at a stop: 12.4's src/components/htmlMediaHelper.js:188-192; in Safari hls.js
    // gives it as a source inside), its video page, whatever its player holds, or one of its readers. A player whose
    // stream broke off counts too unless `whole`: Play can bring a book of DogEar's back. Only looked at, never acted on.
    function playsHere(whole) {
        return /^#!?\/video\b/i.test(location.hash) || readerOpen() ||
            [].some.call(document.querySelectorAll('audio,video'), function (player) {
                return (player.getAttribute('src') || player.querySelector('source')) && !(whole && player.error);
            });
    }

    // The countdown, or an offer when something plays, also when it began during the countdown.
    function reloadSoon(which) {
        if (playsHere()) {
            owed = which;
            showReport(which);
            return;
        }
        which.reloadAt = Date.now() + T.reloadIn;
        save();
        render();
        timer = setTimeout(function () {
            if (mon === which) {
                if (playsHere()) {
                    reloadSoon(which);
                } else {
                    reloadNow();
                }
            }
        }, T.reloadIn);
    }

    // Shown again at each page opened with nothing playing, until answered. A moment later, as a player stops while its
    // page goes. Never a reload by itself: no moment is known to be safe for one (something is being typed, or a play is
    // on its way), and a card too early or too late does no harm. So a song whose stream broke off doesn't hold it back:
    // jellyfin-web leaves its player as it is when the server is down for the retry too (12.4's
    // src/components/playback/playbackmanager.js:3512-3525).
    function offerReload() {
        if (!owed) {
            return;
        }
        setTimeout(function () {
            if (!owed || dialog || (mon && mon !== owed) || playsHere(true)) {
                return;
            }
            if (!OUR_TITLE.test(document.title)) {
                owed.title = document.title;
            }
            mon = owed;
            showReport(mon);
        }, T.quietLook);
    }

    // ---------------------------------------------------------------- maintenance mode

    function untilWords(iso) {
        var d = iso ? new Date(iso) : null;
        if (!d || isNaN(d)) {
            return '';
        }
        return 'Until about ' + dayTime(d) + '.';
    }

    // Any request this server refuses for maintenance: 403, marked.
    REQUEST_HANDLERS.push({
        answered: function (request, status, header) {
            var mark = status === 403 && header(MARK);
            if (mark && ours(request.url)) {
                refused(mark);
            }
        }
    });

    // The server refused a request for maintenance. jellyfin-web goes to its sign-in page underneath ("Access is
    // currently restricted"); the screen covers it, and the page it was on is kept to return to. Not for administrators,
    // nor, on the sign-in page after Sign in as an administrator, for the requests of the same sign-in still on their
    // way. Off that page (gone back, still signed in) the screen shows again. A browser never signed in has no token
    // (undefined): the same as signed out. Nor on another server's page (multiserver), which a song of this one's can still
    // report from.
    // The page is kept with the refusal's mark, which is the maintenance's own: loaded again during it, the page to return
    // to stays, and one kept in an earlier maintenance (over while the browser had the tab put away, say) gives way to
    // this one. The sign-in page, where jellyfin-web goes under the screen, is never kept: any page before it is better.
    function refused(mark) {
        if (maint || admin === true || elsewhere() || (maintWaived && maintWaived.token === (token() || null) && onSignInPage())) {
            return;
        }
        try {
            if (!onSignInPage() && (sessionStorage.getItem(MAINT_RETURN) || '').split(' ')[0] !== mark) {
                sessionStorage.setItem(MAINT_RETURN, mark + ' ' + location.href);
            }
        } catch (e) { /* private mode: reloads where it is */ }
        showMaintenance();
    }

    // jellyfin-web's sign-in routes (12.4's src/apps/modern/routes/legacyRoutes/public.ts:12, :19), not such a word
    // elsewhere.
    function onSignInPage() {
        return /^#!?\/(login|selectserver)\b/i.test(location.hash);
    }

    function showMaintenance() {
        if (!document.body) {
            document.addEventListener('DOMContentLoaded', showMaintenance);
            return;
        }
        addStyle();
        var el = document.createElement('div');
        el.id = 'sciMaintenance';
        el.className = 'sciBackdrop sciMaintenance';
        el.innerHTML = '<div class="sciDialog" role="dialog" aria-modal="true" aria-labelledby="sciMaintTitle" tabindex="-1">' +
            '<h2 id="sciMaintTitle">Jellyfin is down for maintenance</h2>' +
            '<p data-part="message"></p><p class="sciMuted" data-part="until" hidden></p>' +
            '<p class="sciMuted">Only administrators can use it right now. This page carries on by itself when it\'s over.</p>' +
            '<div class="sciActions"><button type="button" class="sciButton" data-act="admin">Sign in as an administrator</button></div></div>';
        el.addEventListener('click', function (e) {
            if (closest(e.target, '[data-act="admin"]')) {
                maintWaived = { token: token() || null };
                closeMaintenance();
                try {
                    sessionStorage.removeItem(MAINT_RETURN);
                    // jellyfin-web goes there itself only for its ApiClient's refusals (12.4's
                    // src/components/router/appRouter.js:206); a refused @jellyfin/sdk request leaves it where it was.
                    if (!onSignInPage()) {
                        var c = client(), to = 'login?serverid=' + (c && c.serverId ? encodeURIComponent(c.serverId()) : '');
                        if (window.Dashboard && Dashboard.navigate) {
                            Dashboard.navigate(to);
                        } else {
                            location.hash = '#/' + to;
                        }
                    }
                } catch (x) { /* none */ }
            }
        });
        document.body.appendChild(el);
        // jellyfin-web keeps trying behind it: its loading spinner (z-index 9999999) would show through.
        document.documentElement.classList.add('sciMaintaining');
        maint = { el: el, timer: null, looks: 0 };
        el.querySelector('.sciDialog').focus();
        pollMaintenance();
    }

    function closeMaintenance() {
        if (!maint) {
            return;
        }
        clearTimeout(maint.timer);
        maint.el.remove();
        document.documentElement.classList.remove('sciMaintaining');
        maint = null;
    }

    // What the server says of maintenance mode to anyone. Off when it is up without this plugin (removed, or it failed to
    // load); rejects when it says neither (a restart during maintenance): asked again later.
    function maintenanceNow() {
        return get('ServerControlInterface/Maintenance').then(function (r) {
            return r.status !== 404 ? json(r) : look().then(function (answer) {
                return answer && answer.without ? { On: false } : json(r);
            });
        });
    }

    // Not while the page is hidden: a viewer's tab left on the screen would ask every 10 seconds for days. Shown again,
    // it looks at once (below). But the first look goes even then: it alone puts the administrator's message on the
    // screen, there when it is shown. Only the latest look goes on: one sent on showing makes one still on its way stale.
    function pollMaintenance() {
        var which = maint;
        if (!which) {
            return;
        }
        clearTimeout(which.timer);
        if (document.hidden && which.looks) {
            return;
        }
        var n = ++which.looks;
        var stale = function () {
            return maint !== which || n !== which.looks;
        };
        var again = function () {
            if (!stale()) {
                which.timer = setTimeout(pollMaintenance, T.maintPoll);
            }
        };
        var message = which.el.querySelector('[data-part="message"]');
        var fill = function (m) {
            message.textContent = m.Message || 'It will be back soon.';
            var until = which.el.querySelector('[data-part="until"]');
            until.textContent = untilWords(m.UntilUtc);
            until.hidden = !until.textContent;
        };
        maintenanceNow().then(function (m) {
            var on = m && m.On;
            if (stale()) {
                // A newer look may yet fail: this one still fills a screen none has filled, and goes no further.
                if (on && maint === which && !message.textContent) {
                    fill(m);
                }
                return;
            }
            if (on) {
                fill(m);
                again();
            } else {
                endMaintenance();
            }
        }, again);
    }

    // Hidden: its timer stops. Shown: a look at once.
    document.addEventListener('visibilitychange', pollMaintenance);

    // Focus stays on the screen: under it, jellyfin-web's sign-in page takes it as it opens (12.4's
    // src/components/viewManager/viewManager.js:49-50), and typing would go to a form nobody sees. Nothing else hears of a
    // focus meanwhile: an open menu of MUI's takes it back for itself, and the two would never end.
    document.addEventListener('focusin', function (e) {
        if (maint) {
            e.stopImmediatePropagation();
            if (!maint.el.contains(e.target)) {
                maint.el.querySelector('[data-act="admin"]').focus();
            }
        }
    }, true);

    // Over: back to the page it was on, signed in as before (nothing signed anyone out), loaded afresh.
    function endMaintenance() {
        var back = null;
        try {
            back = (sessionStorage.getItem(MAINT_RETURN) || '').replace(/^\S* /, ''); // without its mark
            sessionStorage.removeItem(MAINT_RETURN);
        } catch (e) { /* none */ }
        closeMaintenance();
        var target = back ? new URL(back, location.href) : null;
        if (target && (target.pathname + target.search) !== (location.pathname + location.search)) {
            location.replace(target.href);
            return;
        }
        if (target) {
            history.replaceState(history.state, '', target.href);
        }
        location.reload();
    }

    // The sign-in page, while maintenance mode is on (the page was served with m=1): say so before anyone tries, until it
    // is over. Not to someone signed in: before jellyfin-web has started, nobody seems to be.
    var noticeTimer = null;
    var noticeLooks = 0;
    var noticeHidden = false; // by its ×, until someone signs in or out

    function noticeFits() {
        return !token() && !elsewhere() && onSignInPage() && !noticeHidden && !mon;
    }

    function signInNotice() {
        clearTimeout(noticeTimer);
        var n = ++noticeLooks; // only the latest look's answer counts: an older one could bring back what a newer one ended
        if (!OPT.maint || document.hidden || !client()) {
            return; // shown, or with jellyfin-web's client there, it looks at once
        }
        if (!noticeFits()) {
            removeNotice(); // again on the next page (prepare)
            return;
        }
        var again = function () {
            if (n === noticeLooks) {
                noticeTimer = setTimeout(signInNotice, T.maintPoll);
            }
        };
        maintenanceNow().then(function (m) {
            if (n !== noticeLooks) {
                return;
            }
            if (!m || !m.On) {
                OPT.maint = false;
                removeNotice();
                return;
            }
            if (!noticeFits()) {
                return;
            }
            again();
            var el = cardEl();
            el.setAttribute('data-notice', '1');
            fill(el, '<div class="sciHead"><span class="sciDot"></span><b>Down for maintenance</b>' +
                '<button type="button" class="sciClose" data-sci="hide" aria-label="Hide">×</button></div>' +
                '<div class="sciDetail"><p>' + esc(m.Message || '') + '</p>' +
                (m.UntilUtc ? '<p class="sciMuted">' + esc(untilWords(m.UntilUtc)) + '</p>' : '') +
                '<p class="sciMuted">Only administrators can sign in right now.</p></div>');
        }).catch(again); // a restart during maintenance: what it said stays
    }

    function removeNotice() {
        var notice = document.querySelector('#sciCard[data-notice]');
        if (notice) {
            notice.remove();
        }
    }

    document.addEventListener('visibilitychange', signInNotice);

    // ---------------------------------------------------------------- the card

    function removeCard() {
        var el = document.getElementById('sciCard');
        if (el) {
            el.remove();
        }
    }

    // -------------------------------- the restart card

    var STEPS = ['Shutting down', 'Offline', 'Starting', 'Back'];

    function clock(ms) {
        var s = Math.max(0, Math.floor(ms / 1000));
        var m = Math.floor(s / 60);
        s = s % 60;
        return m + ':' + (s < 10 ? '0' : '') + s;
    }

    function slowAfter() {
        return Math.max(60, 3 * (mon.typical || 20)) * 1000;
    }

    function heading() {
        var shutdown = mon.kind === 'shutdown';
        switch (mon.phase) {
            case 'stopping':
                return shutdown ? 'Jellyfin is shutting down' : 'Jellyfin is restarting';
            case 'offline':
                if (mon.kind === 'lost') {
                    return 'Lost the connection to Jellyfin';
                }
                return shutdown ? 'Jellyfin has stopped' : 'Jellyfin is offline';
            case 'starting':
                return 'Jellyfin is starting';
            case 'back':
            case 'report':
                return shutdown ? 'Jellyfin started again' : 'Jellyfin is back';
            case 'reconnected':
                return 'Connected again';
            case 'norestart':
                return mon.oldBoot ? 'Jellyfin didn\'t ' + (shutdown ? 'shut down' : 'restart') : 'Jellyfin is answering';
            default:
                return '';
        }
    }

    function detail() {
        var elapsed = Date.now() - mon.startedAt;
        var html = '';
        if (ACTIVE[mon.phase]) {
            // How long a restart takes: not for a dropped connection, which may be no restart.
            if (mon.kind === 'shutdown' && mon.phase === 'offline') {
                html += '<p class="sciMuted">' + (status && status.InContainer
                    ? 'Docker or Podman may start it again, depending on its restart policy. Watching for it.'
                    : 'Watching in case it starts again.') + '</p>';
            } else if (mon.kind === 'restart' && mon.typical && elapsed < slowAfter()) {
                html += '<p class="sciMuted">Usually back in about ' + esc(duration(mon.typical)) + '.</p>';
            }
            if (mon.kind === 'restart' && elapsed >= slowAfter()) {
                html += '<p><b>Taking longer than usual' + (mon.typical ? ' (usually ' + esc(duration(mon.typical)) + ')' : '') + '.</b></p>';
                if (mon.waiting && mon.waiting.length) {
                    html += '<p>A plugin changed for this restart is the usual cause:</p><ul>' +
                        mon.waiting.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>';
                }
                html += '<p class="sciMuted">The server\'s log says what it is doing' +
                    (status && status.InContainer ? ' (docker logs, followed by the container\'s name)' : '') + '.</p>';
            }
            if (mon.phase === 'stopping' && elapsed > 15000) {
                html += '<p class="sciMuted">Waiting for playback and tasks to stop.</p>';
            }
            return html;
        }
        if (mon.phase === 'norestart') {
            return '<p>' + (mon.oldBoot
                ? 'The server answered all along as the same start, so the ' + mon.kind + ' didn\'t happen. Try again, or check the server\'s log.'
                : 'This page can\'t tell whether it restarted: it had no answer from the server before the ' + mon.kind + ' was asked for. Reload the page to go on with the server as it is now.') + '</p>';
        }
        if (mon.phase === 'reconnected') {
            return '<p class="sciMuted">The server didn\'t restart.</p>';
        }
        // back, report
        var checking = mon.phase === 'back' && mon.failed === undefined && !mon.without;
        if (mon.seconds != null) {
            html += '<p>' + (mon.kind === 'shutdown' ? 'Started again ' : 'Restarted in ') +
                (mon.kind === 'shutdown' ? esc(duration(mon.seconds)) + ' after stopping.' : esc(duration(mon.seconds)) + '.') + '</p>';
        } else if (mon.readyAt) {
            html += '<p>It started again at ' + esc(dayTime(new Date(mon.readyAt))) + '.</p>';
        }
        if (mon.without) {
            html += '<p class="sciError">Server Control Interface didn\'t load after the restart.</p><p class="sciMuted">Dashboard › Plugins shows why.</p>';
        }
        if (mon.failed && mon.failed.length) {
            html += '<p class="sciError">' + (mon.failed.length === 1 ? 'A plugin failed to load:' : 'Plugins failed to load:') + '</p><ul>' +
                mon.failed.map(function (n) { return '<li class="sciError">' + esc(n) + '</li>'; }).join('') +
                '</ul><p class="sciMuted">Dashboard › Plugins shows why.</p>';
        } else if (mon.failed) {
            html += '<p class="sciMuted">Every plugin loaded.</p>';
        } else if (checking) {
            html += '<p class="sciMuted">Checking the plugins…</p>';
        }
        if (mon.stillWaiting && mon.stillWaiting.length) {
            html += '<p>Still waiting for another restart: ' + esc(mon.stillWaiting.join(', ')) + '.</p>';
        }
        if (owed === mon) {
            html += '<p class="sciMuted">Something was playing or open, so the page wasn\'t reloaded. Reload it so it runs the server\'s current scripts.</p>';
        } else if (mon.reloadAt) {
            html += '<p class="sciMuted">Reloading the page<span class="sciLeft" aria-hidden="true"></span>, so it runs the server\'s current scripts.</p>';
        }
        return html;
    }

    function render() {
        // Each render arms its own clock: one armed for a restart's card would otherwise redraw the card that followed it.
        clearTimeout(render.timer);
        updateTitle();
        if (!mon) {
            removeCard();
            renderPlan();
            return;
        }
        if (cardHidden) {
            removeCard();
            return;
        }
        var el = cardEl();
        var phaseAt = { stopping: 0, offline: 1, starting: 2, back: 3, report: 3 }[mon.phase];
        var dot = mon.phase === 'back' || mon.phase === 'report' || mon.phase === 'reconnected'
            ? ((mon.failed && mon.failed.length) || mon.without ? 'sciBad' : 'sciOk')
            : (mon.phase === 'norestart' ? 'sciBad' : '');
        var steps = phaseAt === undefined || mon.kind === 'lost' && phaseAt < 3 ? '' : '<ol class="sciSteps">' + STEPS.map(function (s, i) {
            var cls = i < phaseAt || (i === 3 && phaseAt === 3) ? 'sciDone' : i === phaseAt ? 'sciNow' : '';
            return '<li class="' + cls + '"' + (i === phaseAt ? ' aria-current="step"' : '') + '>' + s + '</li>';
        }).join('') + '</ol>';
        var actions = '';
        if (owed === mon || mon.reloadAt) {
            actions = (owed === mon ? '<button type="button" class="sciButton" data-sci="done">Done</button>'
                : '<button type="button" class="sciButton" data-sci="stay">Stay on this page</button>') +
                '<button type="button" class="sciButton sciPrimary" data-sci="reload">Reload now</button>';
        } else if ((mon.phase === 'back' && mon.failed !== undefined) || mon.without || mon.phase === 'report' || mon.phase === 'norestart') {
            actions = '<button type="button" class="sciButton sciPrimary" data-sci="done">Done</button>';
        }
        var html = '<div class="sciHead"><span class="sciDot ' + dot + '"></span><b>' + esc(heading()) + '</b>' +
            (ACTIVE[mon.phase] ? '<span class="sciTime" aria-hidden="true"></span>' : '') +
            '<button type="button" class="sciClose" data-sci="hide" aria-label="Hide" title="Hide">×</button></div>' +
            steps + '<div class="sciDetail">' + detail() + '</div>' + (actions ? '<div class="sciActions">' + actions + '</div>' : '');
        fill(el, html);
        // The clock and the reload's seconds apart (not read).
        var time = el.querySelector('.sciTime');
        if (time) {
            time.textContent = clock(Date.now() - mon.startedAt);
        }
        var left = el.querySelector('.sciLeft');
        if (left) {
            left.textContent = ' in ' + Math.max(0, Math.ceil((mon.reloadAt - Date.now()) / 1000)) + ' s';
        }
        // The clock runs between the server's answers too.
        if (ACTIVE[mon.phase] || mon.reloadAt) {
            render.timer = setTimeout(render, 1000);
        }
    }

    // The tab's title follows the restart, for an administrator who switched to another tab, then is the page's again.
    function updateTitle() {
        if (!mon) {
            return;
        }
        if (ACTIVE[mon.phase]) {
            var word = mon.phase === 'starting' ? 'Starting' : mon.kind === 'lost' ? 'Offline' : mon.kind === 'restart' ? 'Restarting'
                : mon.phase === 'stopping' ? 'Shutting down' : 'Stopped';
            document.title = '↻ ' + word + ' ' + clock(Date.now() - mon.startedAt) + ' · Jellyfin';
        } else if (mon.phase === 'back' || mon.phase === 'report') {
            document.title = (mon.failed && mon.failed.length ? '⚠ Jellyfin is back, a plugin failed' : '✓ Jellyfin is back');
            if (mon.phase === 'report') {
                var which = mon;
                setTimeout(function () {
                    if (which.title && document.title.indexOf('Jellyfin is back') >= 0) {
                        document.title = which.title;
                    }
                }, 10000);
            }
        } else {
            restoreTitle(mon); // connected again, or it didn't restart
        }
    }

    // Unless the page changed it since.
    function restoreTitle(which) {
        if (which.title && OUR_TITLE.test(document.title)) {
            document.title = which.title;
        }
    }

    // -------------------------------- its buttons

    // A button that rewrote the card it is on leaves focus on the card, if there is one (a keyboard or screen reader
    // user would otherwise start again from the top of the page): on the alerts' next Dismiss or the report's Done, else
    // on the card itself. The card may be a new element (the one under a restart's, once Done ends that). Never on Turn
    // off or Cancel restart: they act at once, and a second Enter (after the last Dismiss, say) would act. Not once
    // focus has moved on (while the server answered).
    function keepFocus(b) {
        var card = document.getElementById('sciCard');
        if (!card || card.contains(b) || !focusLost()) {
            return;
        }
        var next = card.querySelector('[data-sci="alertsSeen"]') || card.querySelector('[data-sci="done"]');
        if (!next) {
            card.setAttribute('tabindex', '-1');
            next = card;
        }
        next.focus();
    }

    // A button disabled while the server answers loses the focus it had: back to it, unless something else has it since.
    function giveFocus(b, had) {
        if (had && focusLost()) {
            b.focus();
        }
    }

    // Cancels, or dismisses, the planned restart with this id, never another planned since. Fails when it may still come: the
    // plugin has no 404 for it (gone already is as good), so that is a proxy's, or the plugin is gone and its plans with it.
    // Too late (409: Jellyfin restarts or stops, the plan's own restart perhaps) it is gone as well: Jellyfin says which in a
    // moment (watchSocket), or the connection goes, and the restart card follows that. With that card off, a toast says it.
    function cancelPlan(id) {
        return api('ServerControlInterface/Restart?plan=' + id, { method: 'DELETE' }).then(function (r) {
            if (r.status === 409 && !OPT.card && window.Dashboard && Dashboard.alert) {
                Dashboard.alert('Jellyfin is already restarting or shutting down.');
            }
            return r.ok || r.status === 409 || (r.status === 404 && look().then(function (answer) {
                return answer && answer.without;
            }));
        }).then(function (gone) {
            if (!gone) {
                throw new Error();
            }
        });
    }

    function onCardClick(e) {
        var b = closest(e.target, '[data-sci]');
        if (!b) {
            return;
        }
        var what = b.getAttribute('data-sci');
        var focused = document.activeElement === b;
        // The button says so, and the server is asked: it may have done it with only its answer lost, and the card then goes.
        var failed = function (words) {
            return function () {
                b.disabled = false;
                b.textContent = words;
                giveFocus(b, focused);
                loadStatus().catch(function () { /* the next look */ }).then(function () {
                    keepFocus(b);
                });
            };
        };
        if (what === 'reload') {
            reloadNow();
        } else if (what === 'stay') {
            showReport(mon);
        } else if (what === 'done') {
            closeReport();
        } else if (what === 'hide') {
            if (!mon) {
                noticeHidden = true; // the sign-in page's notice: nothing else hides with it
                signInNotice();
            } else if (following()) {
                cardHidden = true;
                render();
            } else {
                closeReport();
            }
        } else if (what === 'cancelPlan' || what === 'dropMissed') {
            b.disabled = true;
            var id = b.getAttribute('data-plan'); // the plan this card shows: the status may hold another by now
            cancelPlan(id).then(function () {
                // A look sent before this answer may have been read before the cancel (the server takes requests in
                // any order): one sent now is the latest, so none of those is kept, and it shows what came since
                // (another administrator's plan, say), as for a plan made from the dialog.
                if (status && status.Plan && status.Plan.Id === id) { // not one a look has shown meanwhile
                    amendStatus('Plan', null);
                }
                renderPlan();
                keepFocus(b);
                loadStatus().catch(function () { /* the next look */ });
            }).catch(failed('Didn\'t ' + (what === 'dropMissed' ? 'dismiss' : 'cancel') + '. Try again'));
        } else if (what === 'planNow') {
            tryOpenDialog('now');
        } else if (what === 'alertsOpen') {
            location.hash = HEALTH_PAGE;
        } else if (what === 'alertsSeen') {
            var p = prefs();
            p.alertsSeen = p.alertsSeen || {};
            alertsShown.forEach(function (k) { // those shown, even if another tab's Dismiss moved others up meanwhile
                p.alertsSeen[seenKey(k)] = Date.now();
            });
            savePrefs(p);
            renderPlan();
        } else if (what === 'maintOff') {
            b.disabled = true;
            api('ServerControlInterface/Maintenance', { method: 'DELETE' }).then(json).then(function (line) {
                // As for a cancel: shown at once, then a look sent now.
                amendStatus('Maintenance', line);
                renderPlan();
                keepFocus(b);
                loadStatus().catch(function () { /* the next look */ });
            }, failed('Didn\'t turn off. Try again'));
        }
        keepFocus(b);
    }

    // -------------------------------- a scheduled restart, maintenance mode and the health alerts

    function maintenanceWords(m) {
        var since = m.SinceUtc ? new Date(m.SinceUtc) : null;
        var lines = ['Only administrators can use Jellyfin.'];
        var who = (since && !isNaN(since) ? 'Since ' + dayTime(since) : 'On') + (m.By ? ', by ' + m.By : '') + '.';
        lines.push(who + (m.UntilUtc ? ' Turns off by itself at ' + dayTime(new Date(m.UntilUtc)) + '.' : ''));
        if (m.Finishing && m.Finishing.length) {
            lines.push('Finishing: ' + m.Finishing.join('; ') + '.');
        }
        return lines;
    }

    // The settings page refreshes on sci-status: sent when what this script knows of the plan or maintenance mode changes,
    // and only then, so that can't go round.
    var told = 'null';
    function tell() {
        var now = JSON.stringify(status && [status.Plan, status.Maintenance]);
        if (now !== told) {
            told = now;
            try {
                window.dispatchEvent(new Event('sci-status'));
            } catch (e) { /* an old browser */ }
        }
    }

    // The name an alert is dismissed under: this server's own, as another at the same address (another base URL) shares the
    // device's storage and can have the same alert.
    function seenKey(k) {
        return OPT.server + '|' + k;
    }

    // The health alerts not dismissed on this device, but not on the health page, which shows them.
    function alertsToShow() {
        var all = status && status.Alerts;
        if (!all || ON_HEALTH.test(location.hash)) {
            return [];
        }
        var seen = prefs().alertsSeen || {};
        return all.filter(function (a) {
            return !seen[seenKey(a.Key)];
        });
    }

    // The dismissed keys, each with when this device last had it from the server. One it hasn't had for a day is
    // forgotten, so the same finding then shows again: it may have gone and come back meanwhile, unseen here. Not sooner,
    // so a list without it for a while (a disk on its limit, a check that couldn't reach a share) doesn't bring back what
    // was dismissed. Null (the alerts off, or the server's first check not done yet) says nothing.
    function forgetAlerts(all) {
        var p = prefs();
        var seen = p.alertsSeen;
        if (!all || !seen) {
            return;
        }
        var now = Date.now();
        Object.keys(seen).forEach(function (k) {
            if (now - seen[k] > T.forgetAfter) {
                delete seen[k]; // not seen here for a day: maybe gone and back meanwhile
            }
        });
        all.forEach(function (a) {
            if (seen[seenKey(a.Key)]) { // not a.Key alone, as up to 0.6.0.0: which server's isn't known, so it is told again
                seen[seenKey(a.Key)] = now;
            }
        });
        savePrefs(p);
    }

    function alertsHtml(alerts, second) {
        var problems = alerts.filter(function (a) {
            return a.Problem;
        }).length;
        var looks = alerts.length - problems;
        return '<div class="sciHead' + (second ? ' sciSecond' : '') + '"><span class="sciDot' + (problems ? ' sciBad' : '') + '"></span><b>Server health: ' +
            [problems ? plural(problems, 'problem', 'problems') : '', looks ? plural(looks, 'thing', 'things') + ' to look at' : ''].filter(Boolean).join(' and ') +
            '</b></div><div class="sciDetail">' + alerts.slice(0, 3).map(function (a) {
                return '<p>' + esc(a.Text) + '</p>';
            }).join('') + (alerts.length > 3 ? '<p class="sciMuted">And ' + (alerts.length - 3) + ' more on the Server health page.</p>' : '') + '</div>' +
            '<div class="sciActions"><button type="button" class="sciButton" data-sci="alertsSeen">Dismiss</button>' +
            '<button type="button" class="sciButton sciPrimary" data-sci="alertsOpen">Open Server health</button></div>';
    }

    // A scheduled restart, maintenance mode and the health alerts, in the corner of the dashboard's pages while nothing
    // else is there.
    function renderPlan() {
        tell();
        if (mon || cardHidden) {
            return;
        }
        var plan = status && status.Plan;
        var m = maintenanceOn();
        var alerts = admin === true && onAdminPage() ? alertsToShow() : [];
        alertsShown = alerts.slice(0, 3).map(function (a) {
            return a.Key;
        });
        if ((!plan && !m && !alerts.length) || admin !== true || !onAdminPage()) {
            var shown = document.querySelector('#sciCard:not([data-notice])'); // the sign-in page's notice stays
            if (shown) {
                shown.remove();
            }
            return;
        }
        var html = '';
        if (m) {
            var words = maintenanceWords(m);
            html += '<div class="sciHead"><span class="sciDot"></span><b>Maintenance mode is on</b></div>' +
                '<div class="sciDetail"><p>' + esc(words[0]) + '</p>' + words.slice(1).map(function (w) {
                    return '<p class="sciMuted">' + esc(w) + '</p>';
                }).join('') + '</div>' +
                '<div class="sciActions"><button type="button" class="sciButton sciPrimary" data-sci="maintOff">Turn off</button></div>';
        }
        if (plan) {
            // A missed one stays on the server until it is dismissed or replaced.
            var missed = plan.Missed;
            html += '<div class="sciHead' + (m ? ' sciSecond' : '') + '"><span class="sciDot"></span><b>' + (missed ? 'Scheduled restart missed' : 'Restart scheduled') + '</b></div>' +
                '<div class="sciDetail"><p>' + esc(planWords(plan)) + '</p>' +
                (plan.By ? '<p class="sciMuted">Asked by ' + esc(plan.By) + '.' + (missed ? '' : ' The server keeps it; this page can close.') + '</p>' : '') + '</div>' +
                '<div class="sciActions"><button type="button" class="sciButton" data-plan="' + esc(plan.Id) + '" data-sci="' + (missed ? 'dropMissed">Dismiss' : 'cancelPlan">Cancel restart') + '</button>' +
                '<button type="button" class="sciButton" data-sci="planNow">' + (missed ? 'Restart…' : 'Restart now…') + '</button></div>';
        }
        var el = cardEl();
        el.removeAttribute('data-notice');
        // Each part rewritten only when what it says changes, so a screen reader reads only that part, and a Cancel on
        // its way or failed stays as it is: unchanged every 30 s, or when an alert's words change (a disk filling).
        fill(el, '<div></div><div></div>');
        fill(el.firstChild, html);
        fill(el.lastChild, alerts.length ? alertsHtml(alerts, !!html) : '');
    }

    // ---------------------------------------------------------------- the dialog

    // -------------------------------- what it shows

    // Each choice, its words, and what it does where that never changes (updateDialog writes the others).
    var MODES = [
        ['now', 'Now', ''],
        ['idle', 'When nobody is watching', 'Waits until nothing is playing or recording and no task is running, then restarts. The server keeps it: this page can close.'],
        ['countdown', 'In a few minutes, warning viewers', 'Shows the countdown on every screen now, and again a minute before.'],
        ['at', 'At a set time', '']
    ];

    // Today, or tomorrow once passed (25 hours away on the day the clocks go back: sendDialog says so).
    function nextTime(hhmm) {
        var parts = String(hhmm || '04:00').split(':');
        var d = new Date();
        d.setHours(+parts[0] || 0, +parts[1] || 0, 0, 0);
        if (d <= Date.now()) {
            d.setDate(d.getDate() + 1);
        }
        return d;
    }

    // What is happening on the server, and what a restart (or, with shutdown, a shutdown) would do to it.
    function nowSummary(s, shutdown) {
        if (!s) {
            return '<p class="sciMuted">Checking what is happening on the server…</p>';
        }
        var html = '';
        var streams = s.Streams || [];
        if (streams.length) {
            html += '<p>' + (streams.length === 1 ? '1 person is watching:' : streams.length + ' people are watching:') + '</p><ul>' +
                streams.map(function (x) {
                    return '<li>' + esc(x.User || 'Someone') + ' on ' + esc(x.Device || x.Client || 'a device') +
                        (x.Title ? ': ' + esc(x.Title) : '') + (x.Paused ? ' <span class="sciMuted">(paused)</span>' : '') +
                        (x.Transcoding ? ' <span class="sciMuted">(transcoding)</span>' : '') + '</li>';
                }).join('') + '</ul>';
        } else {
            html += '<p>Nobody is watching.</p>';
        }
        var tasks = s.Tasks || [];
        if (tasks.length) {
            html += '<p>Running: ' + tasks.map(function (t) {
                return esc(t.Name) + (t.Progress != null ? ' (' + Math.round(t.Progress) + '%)' : '');
            }).join(', ') + '.</p>';
        }
        var waiting = s.WaitingPlugins || [];
        if (waiting.length) {
            html += '<p>' + (shutdown ? 'Waiting for Jellyfin\'s next start: ' : 'Waiting for this restart: ') + waiting.map(function (p) {
                return esc(p.Name + ' ' + p.Version) + (p.Status === 'Deleted' ? ' (removed)' : '');
            }).join(', ') + '.' + (shutdown ? ' The changes take effect when it next starts.' : '') + '</p>';
        } else if (s.PendingRestart) {
            html += '<p>Jellyfin says a restart is needed to apply changes' + (shutdown ? ': they apply when it next starts.' : '.') + '</p>';
        }
        if (s.Plan && !s.Plan.Missed) {
            html += '<p>Already scheduled: ' + esc(planWords(s.Plan, s)) + (shutdown ? '. Shutting down drops it.</p>' : '. This replaces it.</p>');
        }
        var m = s.Maintenance;
        if (m && m.On) {
            html += '<p>' + (!shutdown ? 'Maintenance mode stays on through the restart'
                : m.UntilUtc ? 'Maintenance mode stays on until ' + esc(dayTime(new Date(m.UntilUtc)))
                    : 'Maintenance mode stays on when Jellyfin starts again') + ': only administrators get back in.</p>';
        }
        return html;
    }

    // Whether Jellyfin comes back by itself after a shutdown. SCI sees no restart policy, supervisor or service
    // manager, so it never says it will or won't: in a container one usually starts it again (Jellyfin's Docker guides
    // set unless-stopped, which restarts on any exit), elsewhere a service manager may (the .deb's restarts it only on a
    // failure). The official image under Kubernetes isn't seen as a container (no /.dockerenv): the hedge covers it.
    function nextWords(s) {
        return !s ? 'Jellyfin stops. Whether something starts it again depends on how it is run.'
            : s.InContainer ? 'In a container, Docker or Podman, or the image\'s own supervisor, often starts Jellyfin again at once. ' +
                'Jellyfin\'s Docker guide sets the restart policy unless-stopped, which does. This is then a slower restart. ' +
                'To keep it stopped, stop the container itself (docker stop or podman stop, followed by its name).'
                : 'Jellyfin stops. Unless a service manager starts it again, it stays stopped until it is started on the computer ' +
                    'it runs on: nothing in the web client can start it.';
    }

    function notifyHtml(notify, shutdown) {
        return OPT.card ? '<label class="sciCheck"><input type="checkbox" data-part="notify"' + (notify ? ' checked' : '') + '>' +
            '<span>' + (shutdown ? 'Tell me if it starts again' : 'Tell me when it\'s back') +
            ', with a notification and a sound, if this tab is in the background</span></label>' : '';
    }

    // The Shut down button's form: what a shutdown stops and what happens next, then Cancel, Restart instead or Shut down.
    function shutdownHtml(notify) {
        return '<div class="sciDialog" role="dialog" aria-modal="true" aria-labelledby="sciDialogTitle">' +
            '<h2 id="sciDialogTitle">Shut down Jellyfin</h2>' +
            '<div class="sciNow" data-part="now">' + nowSummary(null) + '</div>' +
            '<p data-part="next">' + esc(nextWords(null)) + '</p>' +
            notifyHtml(notify, true) +
            '<p class="sciError" data-part="error" hidden></p>' +
            '<div class="sciActions"><button type="button" class="sciButton" data-act="cancel" data-part="cancel">Cancel</button>' +
            '<button type="button" class="sciButton" data-act="restart" data-part="restart">Restart instead</button>' +
            '<button type="button" class="sciButton sciPrimary" data-act="go" data-part="go">Shut down</button></div></div>';
    }

    function dialogHtml(notify, kind) {
        if (kind === 'shutdown') {
            return shutdownHtml(notify);
        }
        return '<div class="sciDialog" role="dialog" aria-modal="true" aria-labelledby="sciDialogTitle">' +
            '<h2 id="sciDialogTitle">Restart Jellyfin</h2>' +
            '<div class="sciNow" data-part="now">' + nowSummary(null) + '</div>' +
            '<h3 id="sciWhen">When</h3>' +
            '<div class="sciOptions" role="radiogroup" aria-labelledby="sciWhen">' + MODES.map(function (m) {
                return '<div class="sciOption" role="radio" tabindex="-1" aria-checked="false" data-mode="' + m[0] + '">' +
                    '<span class="material-icons" aria-hidden="true">radio_button_unchecked</span><div class="sciOptionText"><div>' + m[1] + '</div>' +
                    '<div class="sciMuted" data-part="desc-' + m[0] + '">' + m[2] + '</div>' +
                    (m[0] === 'countdown' ? '<label class="sciField">Minutes <input type="number" min="1" max="1440" value="5" data-part="minutes"></label>' : '') +
                    (m[0] === 'at' ? '<label class="sciField">Time <input type="time" value="04:00" data-part="time"></label>' : '') +
                    '</div></div>';
            }).join('') + '</div>' +
            '<label class="sciField" data-part="messageBox"><span class="sciMuted">Message on viewers\' screens, after the time left</span>' +
            '<textarea data-part="message" maxlength="500"></textarea></label>' +
            notifyHtml(notify, false) +
            '<p class="sciError" data-part="error" hidden></p>' +
            '<div class="sciActions"><button type="button" class="sciButton" data-act="cancel" data-part="cancel">Cancel</button>' +
            '<button type="button" class="sciButton sciPrimary" data-act="go" data-part="go">Restart now</button></div></div>';
    }

    // The dialog's parts by name (data-part), found once.
    function partsOf(root) {
        var parts = {};
        [].forEach.call(root.querySelectorAll('[data-part]'), function (el) {
            parts[el.getAttribute('data-part')] = el;
        });
        return parts;
    }

    function dialogMinutes(d) {
        var minutes = parseInt(d.part.minutes.value, 10);
        return isNaN(minutes) ? 5 : Math.max(1, Math.min(1440, minutes));
    }

    function updateDialog(d) {
        var s = d.status && d.asked > statusTaken ? d.status : status;
        var watching = s && s.Streams ? s.Streams.length : 0;
        var go = d.part.go;
        go.disabled = !!(d.busy || d.filling || d.looking || d.gone);
        d.part.cancel.disabled = !!d.busy;
        if (d.kind === 'shutdown') {
            go.textContent = watching ? 'Shut down, stopping ' + plural(watching, 'stream', 'streams') : 'Shut down';
            d.part.restart.disabled = !!(d.busy || d.gone);
            return;
        }
        d.part['desc-now'].textContent = watching
            ? 'Interrupts ' + plural(watching, 'stream', 'streams') + '. ' + (watching === 1 ? 'It' : 'Some') + ' may not go on by ' + (watching === 1 ? 'itself.' : 'themselves.')
            : 'Usually back in ' + (s && s.TypicalSeconds ? 'about ' + duration(s.TypicalSeconds) : 'under a minute') + '.';
        var minutes = dialogMinutes(d);
        var when = nextTime(d.part.time.value);
        d.at = when; // the time told: sendDialog sends this one
        d.part['desc-at'].textContent = (when.toDateString() === new Date().toDateString() ? 'Today' : 'Tomorrow') + ' at ' + timeOfDay(when) +
            '. Viewers are warned 5 minutes before.';
        [].forEach.call(d.root.querySelectorAll('.sciOption'), function (o) {
            var on = o.getAttribute('data-mode') === d.mode;
            o.setAttribute('aria-checked', on ? 'true' : 'false');
            o.tabIndex = on || (!d.mode && o.getAttribute('data-mode') === 'now') ? 0 : -1;
            o.querySelector('.material-icons').textContent = on ? 'radio_button_checked' : 'radio_button_unchecked';
        });
        d.part.messageBox.hidden = d.mode !== 'countdown' && d.mode !== 'at';
        go.textContent = !d.mode ? 'Pick when'
            : d.mode === 'now' ? (watching ? 'Restart now, interrupting ' + plural(watching, 'stream', 'streams') : 'Restart now')
                : d.mode === 'idle' ? 'Restart when nobody is watching'
                    : d.mode === 'countdown' ? 'Restart in ' + plural(minutes, 'minute', 'minutes')
                        : 'Restart at ' + timeOfDay(when);
    }

    // What is happening on the server, once it answers, and Now chosen if nothing is yet: watched or not, as most streams
    // go on by themselves after a restart. Nothing can be sent meanwhile (or until it can't be asked), so nobody presses the
    // button before seeing who is watching. Again (after a refusal, or no answer), nor for a second after that: a double
    // click would answer what nobody has read yet. again: what is said of that if Jellyfin still runs the start asked.
    function fillDialog(d, again) {
        d.filling = true;
        updateDialog(d);
        var answer = loadStatus();
        var mine = statusAsked;
        var ready = function () {
            d.filling = false;
            updateDialog(d);
            giveFocus(d.part.go, d.focused);
        };
        var shown = function () {
            d.mode = d.mode || 'now';
            if (again) {
                updateDialog(d);
                setTimeout(ready, T.readFirst);
            } else {
                ready();
            }
        };
        answer.then(function (s) {
            if (dialog !== d) {
                return;
            }
            d.status = s; // kept until a later look's answer is: that look may have failed, leaving the shared one older
            d.asked = mine;
            if (again && d.asks.BootId) {
                sayFailure(d, d.asks.BootId === s.BootId ? again : RESTARTED);
            }
            d.asks = asksOf(s.BootId, s.Plan);
            d.part.now.innerHTML = nowSummary(s, d.kind === 'shutdown');
            if (d.kind === 'shutdown') {
                d.part.next.textContent = nextWords(s);
            } else {
                if (!d.typed) {
                    d.part.minutes.value = s.CountdownMinutes || 5;
                }
                if (!d.wrote) {
                    d.part.message.value = s.ViewerMessage || '';
                }
            }
            shown();
        }, function (e) {
            if (dialog !== d) {
                return;
            }
            d.part.now.innerHTML = '<p class="sciMuted">Couldn\'t ask the server what is happening' + (e && e.status ? ' (HTTP ' + e.status + ')' : '') + '.</p>';
            shown();
        });
    }

    // What a restart is asked of, sent with it: the start and the plan it was shown (Replaces: '' for no plan). No other
    // start is restarted, and no other plan replaced.
    function asksOf(boot, plan) {
        return { BootId: boot || undefined, Replaces: plan ? plan.Id : '' };
    }

    // -------------------------------- opening it, choosing

    // kind: 'restart' (the Restart dialog, the default) or 'shutdown' (its shut-down form).
    function openDialog(held, preset, kind) {
        kind = kind || 'restart';
        if (dialog) {
            if (held) {
                held.cancel(heldWord(kind)); // a second request while the dialog is open: the open one decides
            }
            return;
        }
        addStyle();
        var p = prefs();
        var root = document.createElement('div');
        root.className = 'sciBackdrop';
        root.innerHTML = dialogHtml(p.notify, kind);

        var d = {
            root: root,
            part: partsOf(root),
            held: held,
            kind: kind,
            mode: preset || null,
            // At first of what the page knows, should the dialog's own look fail (bootNow: a quick check may have told of a
            // newer start than the status). Refused as old, what the refusal named (refusedAsOld).
            asks: asksOf(bootNow, status && status.Plan),
            returnFocus: document.activeElement,
            onKey: function (e) {
                onDialogKey(d, e);
            }
        };
        dialog = d;
        try {
            document.body.appendChild(root);
            document.addEventListener('keydown', d.onKey, true);
            root.addEventListener('mousedown', function (e) {
                d.downOnBackdrop = e.target === root;
            });
            root.addEventListener('click', function (e) {
                onDialogClick(d, e);
            });
            root.addEventListener('keydown', function (e) {
                onOptionKey(d, e);
            });
            root.addEventListener('input', function (e) {
                onDialogInput(d, e);
            });

            fillDialog(d);
            // The Restart dialog's choice; the shut-down form has none: Cancel, the safe one.
            (root.querySelector('.sciOption[tabindex="0"]') || d.part.cancel).focus();
        } catch (e) {
            // Half open, it would turn away every later request: closed (focus back where it was), and the caller lets
            // the request go.
            closeDialog(false);
            throw e;
        }
    }

    // Opens the dialog for a caller with no request of Jellyfin's held, or says it couldn't.
    function tryOpenDialog(mode, kind) {
        try {
            openDialog(null, mode, kind);
            return true;
        } catch (e) {
            return false;
        }
    }

    // Jellyfin's own request held for the dialog, cancelled once, whatever answers later. Its cancel failing (the
    // page's own abort throwing) stops nothing here: the request isn't sent either way.
    function cancelHeld(d) {
        var held = d.held;
        d.held = null;
        if (held) {
            try {
                held.cancel(heldWord(d.kind));
            } catch (e) { /* see above */ }
        }
    }

    // What a cancelled request of Jellyfin's says it was (its AbortError's words).
    function heldWord(kind) {
        return kind === 'shutdown' ? 'Shutdown' : 'Restart';
    }

    function closeDialog(cancelled) {
        if (!dialog) {
            return;
        }
        var d = dialog;
        dialog = null;
        d.root.remove();
        document.removeEventListener('keydown', d.onKey, true);
        if (cancelled) {
            cancelHeld(d);
        }
        if (d.returnFocus && d.returnFocus.focus) {
            d.returnFocus.focus();
        }
    }

    // On the whole page while the dialog is open: Escape closes it, and focus stays in it.
    function onDialogKey(d, e) {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (!d.busy) {
                closeDialog(true);
            }
        } else if (e.key === 'Tab') {
            var f = [].slice.call(d.root.querySelectorAll('button,input,textarea,[role=radio][tabindex="0"]')).filter(function (x) { return !x.disabled && x.offsetParent !== null; });
            if (f.length) {
                var i = f.indexOf(document.activeElement); // -1: lost, on a button disabled while the server answers
                if (e.shiftKey && i <= 0) {
                    e.preventDefault();
                    f[f.length - 1].focus();
                } else if (!e.shiftKey && (i < 0 || i === f.length - 1)) {
                    e.preventDefault();
                    f[0].focus();
                }
            }
        }
    }

    // While the dialog's own request is on its way, it can't be closed: the server makes the plan either way, so its
    // answer is shown (or its failure, or that none came: closable again). Beside it, only a click that began there closes
    // it (not a drag out of it, selecting text).
    function onDialogClick(d, e) {
        if (e.target === d.root) {
            if (!d.busy && d.downOnBackdrop) {
                closeDialog(true);
            }
            return;
        }
        var act = closest(e.target, '[data-act]');
        if (act) {
            var which = act.getAttribute('data-act');
            if (which === 'cancel' || which === 'restart') {
                if (!d.busy) {
                    closeDialog(true);
                    if (which === 'restart') {
                        tryOpenDialog(); // the Restart dialog as its button opens it; a held shutdown was cancelled
                    }
                }
            } else {
                sendDialog(d);
            }
            return;
        }
        var option = closest(e.target, '.sciOption');
        if (option) {
            pickMode(d, option.getAttribute('data-mode'));
        }
    }

    // The choices are a radio group: Space or Enter picks one, the arrows move to the next.
    function onOptionKey(d, e) {
        var option = closest(e.target, '.sciOption');
        if (!option || e.target.tagName === 'INPUT') {
            return;
        }
        var all = [].slice.call(d.root.querySelectorAll('.sciOption'));
        var i = all.indexOf(option);
        if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            pickMode(d, option.getAttribute('data-mode'));
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            e.preventDefault();
            var next = all[(i + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length];
            pickMode(d, next.getAttribute('data-mode'));
            next.focus();
        }
    }

    function onDialogInput(d, e) {
        if (e.target === d.part.minutes) {
            d.typed = true; // kept when the settings' minutes arrive
            pickMode(d, 'countdown');
        } else if (e.target === d.part.time) {
            pickMode(d, 'at');
        } else if (e.target === d.part.message) {
            d.wrote = true; // as it was left, empty too
            updateDialog(d);
        }
    }

    function pickMode(d, mode) {
        if (mode !== d.mode) {
            d.looking = null; // a Now not sent yet (sendHeld) isn't any more
        }
        d.mode = mode;
        updateDialog(d);
    }

    // -------------------------------- sending

    // A held request of Jellyfin's own (a restart now, or a shutdown) goes as it was, its asker unnamed as for its own
    // button; otherwise the plugin's endpoint, which notes who asked.
    function sendDialog(d) {
        var shutdown = d.kind === 'shutdown';
        if (d.part.go.disabled) {
            return;
        }
        var at = d.at; // before updateDialog, which moves a time just passed to tomorrow
        keepNotifyChoice(d);
        d.focused = d.part.go === document.activeElement;
        if (d.held && (shutdown || d.mode === 'now')) {
            return sendHeld(d);
        }
        d.busy = true;
        updateDialog(d);
        if (shutdown) {
            api('ServerControlInterface/Shutdown' + (d.asks.BootId ? '?boot=' + d.asks.BootId : ''), { method: 'POST' }).then(json).then(function () {
                if (dialog === d) {
                    closeDialog(false);
                }
                follow('shutdown');
            }, sendFailed(d));
            return;
        }
        var body = { Mode: d.mode, BootId: d.asks.BootId, Replaces: d.asks.Replaces };
        if (d.wrote || d.status) {
            body.Message = d.part.message.value; // else the settings' message isn't in the box yet: the server puts it
        }
        if (d.mode === 'countdown') {
            body.Minutes = dialogMinutes(d);
        } else if (d.mode === 'at') {
            if (at <= Date.now()) {
                return dialogFail(d, 'That time has just passed: it would be tomorrow now. Pick another, or send it again for tomorrow.');
            }
            if (at - Date.now() > 864e5) {
                return dialogFail(d, 'That is more than 24 hours away (the clocks go back tonight). Pick an earlier time.');
            }
            body.At = at.toISOString();
        }
        var mode = d.mode; // what is sent, whatever is clicked while it is on its way
        api('ServerControlInterface/Restart', { method: 'POST', body: body }).then(json).then(function (plan) {
            if (dialog === d) {
                closeDialog(false); // not a newer dialog, opened after this one was closed
            }
            cancelHeld(d); // scheduled instead: Jellyfin's own request doesn't go
            if (mode === 'now') {
                follow('restart');
            } else {
                amendStatus('Plan', plan);
                loadStatus().catch(function () { renderPlan(); });
            }
        }, sendFailed(d));
    }

    // So its caller sees it succeed.
    function letGo(d) {
        closeDialog(false);
        d.held.proceed();
    }

    // A restart now, or a shutdown, of Jellyfin's own: its endpoint takes one of any start, so the server is asked first which
    // it runs. Held back only when that is known to be another: any other answer says nothing of it (a slow server, a proxy),
    // and a server still starting refuses the request itself. Nothing is sent meanwhile, so the dialog can still be closed, or
    // another choice picked.
    function sendHeld(d) {
        var mine = d.looking = {};
        updateDialog(d);
        look().then(function (answer) {
            if (dialog !== d || d.looking !== mine) {
                return;
            }
            d.looking = null;
            if (answer && answer.without) {
                pluginGone(d);
            } else if (d.asks.BootId && answer && answer.bootId && answer.bootId !== d.asks.BootId) {
                refusedAsOld(d, { BootId: answer.bootId });
            } else {
                letGo(d);
            }
        });
    }

    // The endpoint's refusal, in the dialog. It never says that nothing was changed: an answer lost before may have been to a
    // press the server took.
    function sendFailed(d) {
        // No answer, or a proxy's that had none (a 404, 502, 504, Cloudflare's 520 and on): the server may have taken it all
        // the same (a restart scheduled after all, say).
        var noAnswer = function () {
            var words = 'No answer came back: the server may or may not have taken it';
            failLooking(d, words + ', and may have restarted since. See above what it says now.', words + '. See above what it says now.');
        };
        return function (e) {
            var code = e && e.status;
            if (code === 404) {
                look().then(function (answer) {
                    if (!(answer && answer.without)) {
                        noAnswer();
                        return;
                    }
                    pluginGone(d);
                });
            } else if (!code || code > 500) {
                noAnswer();
            } else if (code === 412) {
                e.response.json().then(null, function () { return null; }).then(function (told) { refusedAsOld(d, told || {}); });
            } else if (code === 409) { // the one asked for before, perhaps, whose answer was lost
                dialogFail(d, 'Jellyfin is already restarting or shutting down.');
            } else {
                dialogFail(d, 'The server didn\'t accept it (HTTP ' + code + ').');
            }
        };
    }

    // What the dialog shows is no longer so: a restart nobody told this page of (Docker's, say, with the restart card off), or
    // another administrator's plan. It doesn't say whether what was asked was done: an answer lost before may have been. Nor
    // that it came after the dialog opened: what that shows can be older, when its own look failed.
    var NOW_SAYS = ' since this page last looked. See above what it says now, and send it again only if you still want to.';
    var RESTARTED = 'Jellyfin has restarted' + NOW_SAYS;
    var SCHEDULED = 'A restart was scheduled' + NOW_SAYS;
    var EITHER = 'Jellyfin has restarted, or a restart was scheduled,' + NOW_SAYS;

    // Asked once more it is sent, whether or not the server can be read by then: of the start that refused this one, and in
    // place of the plan that was in its way, as it named them (told). A plan not said to be there stays. That start is the one a
    // restart is followed from too: from the old one (follow), that would be over at the first look, before Jellyfin has stopped.
    // Naming nothing (a proxy put its own page in place of the answer), nothing is compared the next time.
    function refusedAsOld(d, told) {
        if (!told.BootId) {
            d.asks = {};
            bootNow = null;
            return failLooking(d, EITHER);
        }
        var planned = !d.asks.BootId || d.asks.BootId === told.BootId; // of no start: only a plan refuses that
        d.asks = { BootId: told.BootId, Replaces: planned && told.Plan || '' };
        bootNow = told.BootId;
        failLooking(d, planned ? SCHEDULED : RESTARTED);
    }

    // What the server says now is asked for, and shown above the words. same: said instead once it is known to run the same
    // start still.
    function failLooking(d, words, same) {
        d.busy = false;
        sayFailure(d, words);
        if (dialog === d) {
            fillDialog(d, same || words);
        }
    }

    function pluginGone(d) {
        OPT.replace = false; // Jellyfin's own button and requests are its own again, once this is closed
        d.gone = true;
        dialogFail(d, 'Server Control Interface isn\'t loaded on the server. ' + (d.kind === 'shutdown' ? 'Shut down' : 'Restart') + ' from Jellyfin\'s own button instead.');
    }

    function keepNotifyChoice(d) {
        var notifyBox = d.part.notify;
        if (notifyBox) {
            var pr = prefs();
            pr.notify = notifyBox.checked;
            savePrefs(pr);
            if (pr.notify && window.Notification && Notification.permission === 'default') {
                try {
                    Notification.requestPermission();
                } catch (e) { /* not on this browser */ }
            }
        }
    }

    function dialogFail(d, message) {
        d.busy = false;
        sayFailure(d, message);
        updateDialog(d);
        giveFocus(d.gone ? d.part.cancel : d.part.go, d.focused);
    }

    function sayFailure(d, message) {
        var el = d.part.error;
        el.textContent = message;
        el.hidden = false;
    }

    // ---------------------------------------------------------------- the sidebar

    // jellyfin-web lists every plugin's pages under Plugins, whatever section they ask for (12.4's
    // src/apps/dashboard/components/drawer/sections/PluginDrawerSection.tsx:47-57 reads no MenuSection). These ones are
    // about the server: copies of their links go beneath Dashboard, and the links themselves are hidden once the copies
    // are there. The settings page stays under Plugins, and so do all of them in a sidebar laid out another way.
    var MENU = /^#\/configurationpage\?name=ServerControl\w+$/; // Plugin.cs, GetPages
    var MENU_PAGES = 5;
    var menuWatch = null;

    // The admin pages with a sidebar: not the metadata manager (12.4's src/apps/dashboard/AppLayout.tsx:33-34).
    function hasMenu() {
        return onAdminPage() && !/^#!?\/metadata/i.test(location.hash);
    }

    function linksIn(section) {
        var list = closest(document.getElementById(section + '-subheader'), 'ul');
        return list ? [].slice.call(list.querySelectorAll('a')) : [];
    }

    function placeMenu() {
        if (!hasMenu()) {
            menuWatch.disconnect(); // left the dashboard: watched again on the next admin page (prepare)
            menuWatch = null;
            return;
        }
        function isPage(a) { return MENU.test(a.getAttribute('href')); }
        var listed = linksIn('plugins');
        var links = listed.filter(isPage);
        // Each page once, and all of them or none: jellyfin-web gives a plugin's links one React key (PluginDrawerSection.tsx:49),
        // so a list that changed can keep old links beside the new, or, this plugin uninstalled, all but its last.
        var pages = links.filter(function (a, i) {
            return !links.slice(0, i).some(function (b) { return b.getAttribute('href') === a.getAttribute('href'); });
        });
        var home = pages.length === MENU_PAGES && linksIn('server').filter(function (a) { return a.getAttribute('href') === '#/dashboard'; })[0];
        var row = home && closest(home, 'li');
        var menu = document.getElementById('sciMenu');
        if (!row) { // not drawn yet, laid out another way, updated to more pages, or this plugin just uninstalled
            if (menu) {
                menu.remove();
            }
            if (pages.length >= MENU_PAGES) { // fewer: what an uninstall left over, which stays hidden
                listed.forEach(function (a) { a.style.display = ''; });
            }
            return;
        }
        if (!menu) {
            menu = document.createElement('li');
            menu.id = 'sciMenu';
            menu.style.listStyle = 'none';
            pages.forEach(function (a) {
                var copy = a.cloneNode(true);
                copy.style.display = '';
                copy.style.paddingLeft = '32px'; // as Jellyfin indents Libraries' own pages (ServerDrawerSection.tsx:115)
                menu.appendChild(copy);
            });
            row.parentNode.insertBefore(menu, row.nextSibling);
        }
        // The others shown: React may have reused a link hidden here for another page.
        listed.forEach(function (a) { a.style.display = isPage(a) ? 'none' : ''; });
        var open = location.hash.split('&')[0];
        [].forEach.call(menu.children, function (copy) {
            copy.classList.toggle('Mui-selected', copy.getAttribute('href') === open);
        });
    }

    // The sidebar is drawn once its list of pages has come, and again when the window crosses a phone's width: watched
    // on the dashboard's pages, and nowhere else.
    function watchMenu() {
        if (!menuWatch && hasMenu() && window.MutationObserver) {
            menuWatch = new MutationObserver(placeMenu);
            menuWatch.observe(document.body, { childList: true, subtree: true });
            placeMenu();
        }
    }

    // ---------------------------------------------------------------- start

    function resume() {
        var saved = null;
        try {
            saved = JSON.parse(sessionStorage.getItem(STORE));
        } catch (e) { /* none */ }
        if (!saved || !saved.startedAt || Date.now() - (saved.backAt || saved.startedAt) > 30 * 60 * 1000 || saved.without) { // without: this script is here again, so is the plugin
            save();
            return;
        }
        mon = saved;
        if (mon.phase === 'back' || mon.phase === 'report') {
            // Reloaded by the card, or by hand once the server was back; what the plugins did asked now if it wasn't known.
            var which = mon;
            which.reloadAt = null;
            render();
            checkAdmin().then(dropUnlessAdmin); // prepare() may have asked before there was a report
            (which.failed ? Promise.resolve() : readReport(which)).then(function () {
                if (mon === which) {
                    showReport(which);
                }
            });
        } else if (ACTIVE[mon.phase]) {
            render();
            tick();
        } else {
            mon = null;
            save();
        }
    }

    // Administrators only. Asked before it is needed: once a restart begins, the server can't answer.
    function checkAdmin() {
        var c = client();
        if (!c || typeof c.getCurrentUserId !== 'function' || !token()) {
            return Promise.resolve(admin);
        }
        if (elsewhere()) {
            admin = false;
            adminFor = null;
            return Promise.resolve(admin);
        }
        var user = c.getCurrentUserId();
        if (user && user === adminFor && admin !== null) {
            return Promise.resolve(admin);
        }
        var asked = token();
        return Promise.resolve(c.getCurrentUser()).then(function (u) {
            if (token() === asked) { // else an earlier sign-in's
                adminFor = user;
                admin = !!(u && u.Policy && u.Policy.IsAdministrator);
            }
            return admin;
        }, function () {
            return admin;
        });
    }

    var seenHref; // the page and the sign-in the last prepare() was for
    var seenToken;
    var seenAdmin; // and whether that page was an admin page

    function prepare() {
        var t = token();
        var fromAdmin = seenAdmin;
        seenHref = location.href;
        seenAdmin = onAdminPage();
        watchMenu();
        if (t !== seenToken) {
            // Signed in or out: asked again, nothing left hidden, and nothing kept of the last sign-in's /Status (an
            // administrator's), nor taken from one still on its way: jellyfin-web doesn't reload.
            var last = seenToken;
            seenToken = t;
            admin = null;
            status = null;
            statusAt = 0;
            statusFloor = statusAsked;
            alertsShown = [];
            noticeHidden = false;
            if (!following()) {
                cardHidden = false;
            }
            // A finished restart's report goes too; after a reload there is no last sign-in (dropUnlessAdmin, below).
            if (last) {
                dropReport();
            }
        }
        signInNotice();
        checkAdmin().then(function (isAdmin) {
            dropUnlessAdmin(isAdmin);
            if (isAdmin === true && !knownBoot) {
                get('ServerControlInterface/Ping').then(json).then(function (p) {
                    sawBoot(p.bootId);
                }, function () { /* asked again later */ });
            }
            // Drawn again at once for this page, from another admin page (the Server health page shows no card for its
            // alerts) or with a card shown (off the dashboard none, on the Server health page no alerts); not from what
            // this tab saw before it left the dashboard, which may be long gone. Then from the server's answer: also
            // under a restart's card, for when that goes (after the reload's report, say).
            if (fromAdmin || document.querySelector('#sciCard:not([data-notice])')) {
                renderPlan();
            } else {
                tell(); // as renderPlan does: the settings page hears of a sign-out's status cleared
            }
            if (isAdmin === true && onAdminPage()) {
                loadStatus().catch(function () { /* the card waits for the next look */ });
            }
        });
    }

    // Again on each page and sign-in: jellyfin-web's router (createHashRouter, 12.4's src/RootAppRouter.tsx:22) moves
    // with pushState, which fires neither hashchange nor popstate, but each page sends requests. Once a move: going
    // back fires both.
    function moved() {
        if (location.href !== seenHref || token() !== seenToken) {
            prepare();
            offerReload();
        }
    }
    REQUEST_HANDLERS.push({ answered: moved });

    // jellyfin-web sets window.ApiClient as it starts, and again on signing in.
    var tries = 0;
    var waitClient = null;
    var clientSeen = false;
    var lookForClient = function () {
        if (!clientSeen && client()) {
            clientSeen = true;
            signInNotice(); // the sign-in page: no token to come
        }
        if ((client() && token()) || ++tries > 120) {
            clearInterval(waitClient);
            moved();
            return true;
        }
        return false;
    };
    if (!lookForClient()) {
        waitClient = setInterval(lookForClient, 500);
    }
    window.addEventListener('hashchange', moved);
    window.addEventListener('popstate', moved);
    // A scheduled restart and maintenance mode change soon; the health alerts are checked every few minutes, and a missed
    // restart only waits for someone to dismiss it.
    setInterval(function () {
        var plan = status && status.Plan;
        if (!document.hidden && admin === true && onAdminPage() && !mon
            && (maintenanceOn() || (plan && !plan.Missed) || ((plan || OPT.alerts) && Date.now() - statusAt >= T.alertsEvery))) {
            loadStatus().catch(function () { /* next time */ });
        }
    }, T.statusEvery);

    window.ServerControlInterface = {
        openRestartDialog: tryOpenDialog, // false: it couldn't open (the settings page then asks as Jellyfin does)
        refresh: loadStatus,
        state: function () {
            return { admin: admin, knownBoot: knownBoot, mon: mon, status: status, dialog: !!dialog, maintenance: !!maint };
        }
    };

    // An engine without fetch has it once jellyfin-web's scripts have run (see nativeFetch).
    if (!prevFetch && document.readyState !== 'complete') {
        window.addEventListener('load', resume);
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', resume);
    } else {
        resume();
    }
})();
