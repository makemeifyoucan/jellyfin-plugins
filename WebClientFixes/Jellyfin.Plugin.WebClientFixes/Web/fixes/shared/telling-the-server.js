// ================================================================== shared: telling the server
var REPORT_EVERY = 60000;
var CLEAN_EVERY = 3600000; // the server counts one clean pass an hour per device and fix (CleanSpacing)
var lastEvidence = {}, pending = {}, lastReport = 0, reportTimer = null, sending = false, hiddenWhileSending = false;

// A fix stepped in. The server hears of it at most once a minute per device, every fix in one report, with how many
// times each stepped in since the last report (the latest detail), so its count is every time without a request each
// time.
function applied(fix, detail) {
    W.applied[fix] = (W.applied[fix] || 0) + 1;
    W.log.push({ at: new Date().toISOString(), fix: fix, detail: detail || '' });
    if (W.log.length > 50) {
        W.log.shift();
    }
    say(fix + (detail ? ': ' + detail : ''));
    var p = pending[fix] || (pending[fix] = { Fix: fix, Detail: null, Count: 0 });
    p.Count++;
    p.Detail = detail || null;
    report();
}

// One report on its way: what steps in meanwhile, or counts the server didn't take, go in the next. now: without
// waiting for the minute. A report that gets no answer holds the next until the network gives up on it.
function report(now) {
    if (sending || reportTimer) {
        return; // the report on its way, or the one waiting for its minute, takes this too
    }
    var fixes = Object.keys(pending);
    if (!fixes.length) {
        return;
    }
    // From the last report's answer (one held until sign-in counts from then), never more than the minute (a clock
    // set back).
    var wait = lastReport && !now ? Math.min(lastReport + REPORT_EVERY - Date.now(), REPORT_EVERY) : 0;
    if (wait > 0) {
        reportTimer = setTimeout(function () {
            reportTimer = null;
            report();
        }, wait);
        return;
    }
    var reports = fixes.map(function (fix) { return pending[fix]; });
    pending = {};
    sending = true;
    post('WebClientFixes/AppliedAll', reports, function (again) {
        sending = false;
        lastReport = Date.now();
        if (again) {
            reports.forEach(function (r) {
                if (pending[r.Fix]) {
                    pending[r.Fix].Count += r.Count; // with the newer detail
                } else {
                    pending[r.Fix] = r;
                }
            });
        }
        var hid = hiddenWhileSending;
        hiddenWhileSending = false;
        report(hid);
    });
}

// What waits for its minute goes as the page is hidden (another app, the screen off, a tab closing): the last chance
// to send it, where Android may stop the app or the tab takes the timer with it; with a report on its way, as that
// one is answered, unless the page is back by then. Steps while hidden (audio playing in the background) wait for
// their minute again. Heard from the start. (A check's result waiting to go again keeps its own minute: rare, the
// server out of reach.)
function reportOnHide() {
    if (!document.hidden) {
        hiddenWhileSending = false;
        return;
    }
    if (sending) {
        hiddenWhileSending = true;
    } else if (reportTimer) {
        clearTimeout(reportTimer);
        reportTimer = null;
        report(true);
    }
}

// What a check saw: "clean" (Jellyfin handled it by itself, sent while checking, at most once an hour: the server
// counts no more), "bug" or "fixed" (once a page), for each user of the page: a second user's word can be what the
// check needs. Nothing is sent for fixes that are simply on. Watching, only the bug is sent, and it also brings the
// fix back on (comeBack): "fixed" is a check's word alone. The bug counts from anyone. "clean" and "fixed" are the
// word of the page's user, and tell nothing while nobody has signed in on it.
function evidence(fix, result, detail) {
    var user = pageUser(), key = fix + '|' + result + '|' + user, now = Date.now();
    var told = result === 'bug' ? checking(fix) || watching(fix) : checking(fix) && user;
    if (told && !(lastEvidence[key] && (result !== 'clean' || now - lastEvidence[key] < CLEAN_EVERY))) {
        lastEvidence[key] = now;
        W.checks.push({ at: new Date(now).toISOString(), fix: fix, result: result, detail: detail || '' });
        if (W.checks.length > 50) {
            W.checks.shift();
        }
        say('check ' + fix + ': ' + result + (detail ? ' (' + detail + ')' : ''));
        postChecked({ Fix: fix, Result: result, Detail: detail || null }, key, result === 'bug' ? null : user, 0);
    }
    if (result === 'bug') {
        comeBack(fix);
    }
}

// The bug happened: reported, and whether to repair it, which from here on it always is (comeBack).
function bug(fix, detail) {
    evidence(fix, 'bug', detail);
    return repairing(fix);
}

// Checking, one look settled that Jellyfin handles the bug by itself: reported (the server retires the fix,
// for one with a Waiting in Fixes.cs, on an administrator's word or two users'), and the fix stands down on this
// page from now on, whoever signs in: a second user's look comes with their next page load.
function fixed(fix, detail) {
    if (checking(fix)) {
        evidence(fix, 'fixed', detail);
        mode[fix] = 'off';
    }
}

// Watching, the bug showed up: the fix is back on here from now on (the server switches it on for every device).
function comeBack(fix) {
    if (watching(fix)) {
        mode[fix] = 'fix';
        say(fix + ': the bug is back, so the fix is on again');
    }
}

// A check's result that didn't reach the server: sent again a minute later, ten times at most, then forgotten, so
// that the next one seen is sent. as: post's.
function postChecked(body, key, as, tries) {
    post('WebClientFixes/Checked', body, function (again) {
        if (again && tries < 10) {
            setTimeout(function () { postChecked(body, key, as, tries + 1); }, REPORT_EVERY);
        } else if (again) {
            delete lastEvidence[key];
        }
    }, as);
}

// Sends a report once jellyfin-web's API client is signed in, however long that takes (a fix may step in on the
// sign-in page), then done(again): again, the server didn't take it (restarting, or out of reach) and it can be sent
// again; an answer of 4xx is final (a fix this server doesn't know, a sign-in it refused). as: the user whose word it
// is, if it is one's. The server takes it as the word of whoever is signed in as it is sent, and jellyfin-web signs
// out and in without a page load (utils/dashboard.js logout): with someone else signed in, it isn't sent (again).
var unsent = [], signInTimer = null, looksOnceShown = false;

function post(path, body, done, as) {
    var c = window.ApiClient, sent = null;
    if (!c || typeof c.ajax !== 'function' || !c.accessToken || !c.accessToken()) {
        unsent.push([path, body, done, as]);
        lookForSignIn();
        return;
    }
    if (as && as !== signedInUser()) {
        done(true);
        return;
    }
    try {
        sent = c.ajax({ type: 'POST', url: c.getUrl(path), data: JSON.stringify(body), contentType: 'application/json' });
    } catch (e) { /* not sent */ }
    if (sent && typeof sent.then === 'function') {
        sent.then(function () { done(false); }, function (failed) { done(!(failed && failed.status >= 400 && failed.status < 500)); });
    } else {
        done(!sent);
    }
}

// Every 2 s while a report waits, but not while the page is hidden: a signed-out tab can stay in the background for
// days. Looked for again once it is shown.
function lookForSignIn() {
    if (!looksOnceShown) {
        looksOnceShown = true;
        onVisible(lookForSignIn);
    }
    if (unsent.length && !signInTimer && !document.hidden) {
        signInTimer = setTimeout(postUnsent, 2000);
    }
}

function postUnsent() {
    signInTimer = null;
    if (document.hidden) {
        return;
    }
    var waiting = unsent;
    unsent = [];
    waiting.forEach(function (u) { post(u[0], u[1], u[2], u[3]); });
}

// A promise whose failure is Jellyfin's to show, or doesn't matter: not left unhandled.
function ignoreFailure(p) {
    if (p && typeof p.catch === 'function') {
        p.catch(noop);
    }
}

// The server's address as jellyfin-web's API client has it (with its base URL, if any; lower case, no '/' at the
// end), else the page's: the web client is served at <server>/web/.
function serverAddress() {
    var api = window.ApiClient, address = '';
    try {
        address = api && typeof api.serverAddress === 'function' ? api.serverAddress() : '';
    } catch (e) { /* the page's, then */ }
    if (!address) {
        var loc = window.location, base = /^(.*?)\/web(?:\/|$)/i.exec(loc.pathname);
        address = (loc.origin || loc.protocol + '//' + loc.host) + (base ? base[1] : '');
    }
    if (address !== addressSeen) {
        addressSeen = address;
        addressWritten = written(address, false).replace(/\/+$/, '');
    }
    return addressWritten;
}

var addressSeen = null, addressWritten = ''; // the last address serverAddress was given, and as written()

// An address as the URL parser writes it, which is how the SDK and the requests below have it (a default port left
// out, the host in punycode, the path escaped), lower case: the server's as typed in (connectionManager connects to an
// address with a protocol as it is) may differ. Whole, or without its query and fragment; as it is where it doesn't
// parse (a browser without URL).
function written(address, whole) {
    var a = String(address);
    try {
        var u = new URL(a);
        a = whole ? u.href : u.protocol + '//' + u.host + u.pathname;
    } catch (e) { /* as it is */ }
    return a.toLowerCase();
}

// What a server that is up answers at once, to anyone. Not /System/Ping or /System/Info/Public: a Jellyfin still starting
// answers one or the other while it refuses the rest (ServerStartupMessageMiddleware.cs v12.4 38-39, SetupServer.cs 160).
var SERVER_THERE = 'QuickConnect/Enabled';

// The part of an address after the server's (lower case, from its first '/'), or null for one elsewhere. A WebSocket
// address counts as the http(s) one. href: a URL's own href, written already.
function serverPath(url, href) {
    var base = serverAddress(), u = String(url).replace(/^ws(s?):/i, 'http$1:');
    u = href ? u.toLowerCase() : written(u, true);
    return base && u.indexOf(base + '/') === 0 ? u.slice(base.length) : null;
}
