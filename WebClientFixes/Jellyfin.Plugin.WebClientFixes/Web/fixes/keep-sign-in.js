// ================================================================== fix: keep-sign-in: jellyfin-web #8905
//
// Every web client: opening or reloading Jellyfin while the server can't answer for a moment (a reverse proxy's 502
// or timeout, the connection dropping, a page reloaded quickly in some browsers) signs the user out, and the saved
// sign-in is gone. As jellyfin-web starts, once the server has answered /System/Info/Public (tryReconnect),
// connectionManager.js validateAuthentication checks the saved token with a GET of /System/Info (utils/fetch.js
// ajax: it rejects for a status of 400 or more, a network failure, a body that isn't JSON), and its error handler
// clears UserId and AccessToken whatever the failure, not only for a refused token (401, 403). That server object is
// the saved one (getAvailableServers copies only the list), so onSuccessfulConnection saves it cleared
// (jellyfin_credentials) and the sign-in page comes up, after a reload too. It runs at every page load
// (ConnectionRequired.tsx) while auto-login is on.
// Here, that one request (a GET of <server>/System/Info with a token in its Authorization header, before
// jellyfin-web's first 'connected', which follows it) is answered only once the server has really answered: a
// network failure, 408, 429 or 5xx is asked again (onFetchResult's send) after 1, 2, 4, 8, then every 16 s, or later
// if the server's Retry-After says so, for up to 90 s, while jellyfin-web shows its loading spinner (the check has
// no timeout of its own). Any other answer (2xx, 401, 403, another 4xx, a 200 that isn't JSON) goes to jellyfin-web
// as it came, and so does the last one at 90 s, as Jellyfin has it now. Once the page is going (pagehide), nothing
// is answered, so a request a reload aborted never reaches the handler; a page back from the back-forward cache
// (pageshow) asks again. Other /System/Info requests (the dashboard's, apiClient.getSystemInfo) are left alone.
// Not checked after upgrades: seeing what Jellyfin does with a failed check means letting it forget the sign-in,
// and the situation (the server failing in the second between two requests at start-up) seldom comes up.
var SIGN_IN_TRIES_FOR = 90000; // how long the check is asked again while the server can't answer
var SIGN_IN_WAIT_MAX = 16000; // the longest wait between two tries, but for the server's own Retry-After
var signInChecked = false; // jellyfin-web's first 'connected' came: its check at start-up is over

// Whether a fetch is jellyfin-web's check of the saved sign-in at start-up (validateAuthentication: the SDK's
// Authorization header, MediaBrowser Client="…", …, Token="<the saved token>").
function signInCheck(input, init) {
    return !signInChecked && typeof input === 'string' && /\/System\/Info$/.test(input.split(/[?#]/)[0]) &&
        !!init && typeof init === 'object' && String(init.method || 'GET').toUpperCase() === 'GET' &&
        /\bToken="[^"]+"/.test(headerOf(init.headers, 'authorization') || '');
}

// A try's outcome ({ value } or { failed, value }): its HTTP status, 0 for a failed request (the network, an abort).
function statusOf(outcome) {
    return outcome.failed ? 0 : Number(outcome.value && outcome.value.status);
}

// A try's outcome the server may answer otherwise in a moment: a failed request, or 0, 408, 429 or 5xx.
function serverBusy(outcome) {
    var status = statusOf(outcome);
    return status === 0 || status === 408 || status === 429 || status >= 500;
}

// The wait before the next try, after `tries` of them: 1, 2, 4, 8, then 16 s; longer if the server asked (Retry-After,
// in seconds or as a date, readable from the server's own origin only; Jellyfin's start-up server sends 5 s).
function signInWait(outcome, tries) {
    var wait = Math.min(1000 * Math.pow(2, tries - 1), SIGN_IN_WAIT_MAX);
    var headers = !outcome.failed && outcome.value && outcome.value.headers;
    var after = headers && typeof headers.get === 'function' ? headers.get('Retry-After') : null;
    var asked = !after ? NaN : /^\s*\d+\s*$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    return asked > wait ? asked : wait;
}

// The check's answer for jellyfin-web, given once the server has really answered, or 90 s have gone; null for any
// other request.
function keepSignIn(input, init, first, send) {
    if (!repairing('keep-sign-in') || !signInCheck(input, init) || !first || typeof first.then !== 'function') {
        return null;
    }
    var started = Date.now(), tries = 1, failure = null, timer = null, gone = false;
    return new Promise(function (resolve, reject) {
        var settle = function (outcome) {
            window.removeEventListener('pagehide', hidden);
            window.removeEventListener('pageshow', shown);
            var status = statusOf(outcome);
            if (failure && status >= 200 && status < 300) {
                applied('keep-sign-in', 'kept the saved sign-in: its check at start-up failed (' + failure + '), and the server answered try ' + tries);
            } else if (failure && serverBusy(outcome)) {
                say('keep-sign-in: the server still couldn\'t answer the sign-in check after ' + tries + ' tries: left to Jellyfin');
            }
            (outcome.failed ? reject : resolve)(outcome.value);
        };
        var heard = function (n, outcome) {
            if (n !== tries || gone) {
                return; // asked again since, or the page is going: a request a reload aborted never reaches jellyfin-web
            }
            var wait = serverBusy(outcome) ? signInWait(outcome, tries) : -1;
            if (wait < 0 || Date.now() + wait - started > SIGN_IN_TRIES_FOR) {
                settle(outcome);
                return;
            }
            failure = failure || (outcome.failed ? message(outcome.value) : String(statusOf(outcome)));
            timer = setTimeout(again, wait);
        };
        var listen = function (p) {
            var n = tries;
            p.then(function (value) {
                heard(n, { value: value });
            }, function (e) {
                heard(n, { failed: true, value: e });
            });
        };
        var again = function () {
            timer = null;
            tries++;
            var p;
            try {
                p = send();
            } catch (e) {
                p = Promise.reject(e);
            }
            listen(Promise.resolve(p));
        };
        var hidden = function (e) {
            if (sentByView(e)) {
                return;
            }
            gone = true;
            clearTimeout(timer);
        };
        var shown = function (e) {
            if (e.persisted && gone) {
                gone = false;
                again();
            }
        };
        window.addEventListener('pagehide', hidden);
        window.addEventListener('pageshow', shown);
        listen(first);
    });
}

FIXES['keep-sign-in'] = function () {
    onTrigger('connected', function (obj, args, dispatch) {
        if (obj && typeof obj.connectToServer === 'function') {
            signInChecked = true; // the connection manager's: its check at start-up is over
        }
        return dispatch();
    });
    onFetchResult(keepSignIn); // before jellyfin-web's first request
};
