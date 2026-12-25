/*
 * Web Client Fixes (device side). Works around bugs in jellyfin-web, which the Android app and the LG TV app also run,
 * until Jellyfin fixes them. The server adds this script to jellyfin-web's index.html, ahead of jellyfin-web's own
 * scripts, so its hooks are in place first. Its URL changes only with the plugin version (one cached copy per device);
 * which fixes run, and how, comes in the script tag's data attributes:
 *   data-f  repair, as always;
 *   data-c  repair, and report to the server when the situation behind the bug came up and Jellyfin handled it by itself
 *           ("clean"), or when the bug happened ("bug"): checking whether Jellyfin still needs the fix, after an upgrade.
 *           Where one look settles it, Jellyfin handling the bug is "fixed": the fix stands down, and the server retires it;
 *   data-w  the fix is off and Jellyfin runs as it is; when the bug shows up anyway it is reported, and the fix switches
 *           back on, on this device at once and on the server for every device.
 *
 * Layout: set-up; shared helpers (modes and the console, telling the server, the page, requests, waiting for
 * jellyfin-web's objects, playback, the query cache, the Chromecast player, Web Audio); then one section per fix, in
 * the settings page's order (Android, phones, TVs, computers, every device), each ending with FIXES['<id>'], the
 * function that installs its hooks. playing-favorite, late-stop, app-script-cache, sessions-hardware and
 * library-add-scan have no section: they work on the server alone (Web/PlayingFavorite.cs, Web/LateStop.cs,
 * Web/AppScriptCache.cs, Web/SessionsHardware.cs, Web/LibraryAddScan.cs). The sections over 300 lines are split into sub-sections
 * (// ---): shared: playback (playbackManager and its events; Jellyfin's players and media elements; hooks into plays
 * and events), dashboard-live (the Devices list; the Activity and Alerts lists; the hooks), home-rows (rows marked stale
 * and their fetches; watch-status changes; the hooks), stream-stop (a load a stop ended) and next-stop (the gap, the
 * move and the players; a Stop in a gap or a move; the Stop carried out; the next item's plays; a load a stop ended; the
 * hooks). Then the start, which calls those for the fixes that are on, each on its own so one failing can't stop the
 * others.
 *
 * When a fix steps in it says so in the console and, at most once a minute and as the page is hidden (every fix in one
 * report), to the server.
 * window.__webClientFixes = { version, fixes, modes, applied, log, checks, found, failed, startMs, contextStates() },
 * for checking on a device (in its developer tools); failed lists what threw at the start or in a hook (the console
 * has it too), and startMs is how long the script took to start, in ms.
 */
(function () {
    'use strict';
    if (window.__webClientFixes) {
        return;
    }

    // ================================================================== set-up
    var perf = window.performance, startedAt = perf && perf.now ? perf.now() : null;
    var tag = document.currentScript || document.querySelector('script[src*="WebClientFixes/fixes.js"]');
    var src = (tag && tag.src) || '';
    // data-f/-c/-w on the tag; a page from before 0.14 put them in the URL (?f=&c=&w=).
    var setting = function (name) {
        var data = tag && tag.getAttribute && tag.getAttribute('data-' + name);
        if (data !== null && data !== undefined) {
            return data;
        }
        var m = new RegExp('[?&]' + name + '=([^&]*)').exec(src);
        return m ? decodeURIComponent(m[1]) : '';
    };
    var on = {}, mode = {};
    [['f', 'fix'], ['c', 'check'], ['w', 'watch']].forEach(function (p) {
        setting(p[0]).split(',').forEach(function (f) {
            if (f && !mode[f]) {
                mode[f] = p[1];
                on[f] = true;
            }
        });
    });
    var W = window.__webClientFixes = { version: setting('v') || null, fixes: on, modes: mode, applied: {}, log: [], checks: [], found: {}, failed: [] };
    var FIXES = {}; // id -> the function that installs the fix's hooks (each fix's section ends by setting it)
    var AFTER_START = []; // what a section does once the fixes have started, its own on or not

    // ================================================================== shared: modes, the console, small helpers

    // Repairs: switched on, or being checked. Watching: off, looking out for the bug. A check that saw Jellyfin fix the
    // bug (fixed) leaves the mode 'off' for the rest of the page, which none of these answers to, as for a fix not on.
    function repairing(fix) {
        return mode[fix] === 'fix' || mode[fix] === 'check';
    }

    function fixing(fix) {
        return mode[fix] === 'fix';
    }

    function checking(fix) {
        return mode[fix] === 'check';
    }

    function watching(fix) {
        return mode[fix] === 'watch';
    }

    function say(text) {
        try {
            console.info('[Web Client Fixes] ' + text);
        } catch (e) { /* no console */ }
    }

    // A fix that couldn't start, or a hook that threw: in the console and in W.failed (the start-up check reads it), each
    // text once and the first 20 only, so a hook that throws at every request or render neither fills the console for as
    // long as the page is open nor crowds out a different failure.
    function noteFailure(text) {
        if (W.failed.length < 20 && W.failed.indexOf(text) < 0) {
            W.failed.push(text);
            say(text);
        }
    }

    // Never throws: the hooks call it on their way back to Jellyfin's own code (a play, an event's dispatch), where a
    // throw would reach the caller.
    function message(e) {
        try {
            return String((e && e.message) || e).slice(0, 120);
        } catch (x) {
            return 'an error that can\'t be read';
        }
    }

    // For a callback that has nothing to do, or a promise whose failure doesn't matter (failed: nothing changed).
    function noop() {}

    // A copy of o, with changes (optional) written over it.
    function copyOf(o, changes) {
        var c = {};
        [o, changes].forEach(function (from) {
            for (var k in from) {
                if (Object.prototype.hasOwnProperty.call(from, k)) {
                    c[k] = from[k];
                }
            }
        });
        return c;
    }

    // A fix's handler that threw in a hook of jellyfin-web's or the browser's: what it hooks named in the console and
    // W.failed. A step the fix takes through Jellyfin's code (a destroy, an invalidate, the router's back) failing is
    // the fix's; Jellyfin's own listeners failing on an event Jellyfin would have had anyway are Jellyfin's, not listed.
    function hookFailed(what, e) {
        noteFailure('could not hook ' + what + ': ' + message(e));
    }

    // f(args...)'s answer, or undefined when it throws (hookFailed: what it hooks named), so a fix failing stops neither
    // the others nor the page.
    function attempt(what, f, args) {
        try {
            return f.apply(null, args);
        } catch (e) {
            hookFailed(what, e);
            return undefined;
        }
    }

    // Calls each of fns with args (attempt).
    function callEach(fns, args, what) {
        fns.forEach(function (f) {
            attempt(what, f, args);
        });
    }

    // Bits a second in megabits, to two places, for the log.
    function megabits(bps) {
        return String(Math.round(bps / 10000) / 100);
    }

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
    var unsent = [];

    function post(path, body, done, as) {
        var c = window.ApiClient, sent = null;
        if (!c || typeof c.ajax !== 'function' || !c.accessToken || !c.accessToken()) {
            if (unsent.push([path, body, done, as]) === 1) {
                setTimeout(postUnsent, 2000);
            }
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

    function postUnsent() {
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

    // The part of an address after the server's (lower case, from its first '/'), or null for one elsewhere. A WebSocket
    // address counts as the http(s) one. href: a URL's own href, written already.
    function serverPath(url, href) {
        var base = serverAddress(), u = String(url).replace(/^ws(s?):/i, 'http$1:');
        u = href ? u.toLowerCase() : written(u, true);
        return base && u.indexOf(base + '/') === 0 ? u.slice(base.length) : null;
    }

    // ================================================================== shared: the page

    // One listener for the page coming back to the front (from another app, the app's own player, the lock screen).
    var visibleFns = null;

    function onVisible(fn) {
        if (!visibleFns) {
            visibleFns = [];
            document.addEventListener('visibilitychange', function () {
                if (!document.hidden) {
                    callEach(visibleFns, [], 'the page shown again');
                }
            });
        }
        visibleFns.push(fn);
    }

    // One listener for jellyfin-web's video page (#videoOsdPage, video/index.js) starting to close, however it is left
    // (the router's pushState or replaceState, Back, a link): viewManager fires viewbeforehide, which bubbles, on the
    // view it leaves, for the next of its own views (viewContainer's onBeforeChange) and for a React page alike
    // (Page.tsx, through viewManager.hideView()); viewhide follows it on the same view. The page's own handlers hang on
    // it too, among them onViewHideStopPlayback (a video still playing: fullscreen given back, the player stopped).
    // Captured on the document, so each fn runs ahead of them. A page in a layout of its own (the dashboard's, the
    // metadata editor's, plugin pages) takes the old layout's views, the video page among them, out of the document
    // before viewManager closes the one left, so that viewbeforehide reaches only the page: it is heard there too,
    // captured on the page from when it is shown (viewbeforeshow), which runs it ahead of the page's own handlers
    // (at the target, capturing listeners go first: Chromium 89 on, Firefox 89 on).
    var videoClosingFns = null;

    function onVideoPageClosing(fn) {
        if (!videoClosingFns) {
            videoClosingFns = [];
            document.addEventListener('viewbeforehide', function (e) {
                if (e.target && e.target.id === 'videoOsdPage') {
                    videoPageClosing();
                }
            }, true);
            document.addEventListener('viewbeforeshow', function (e) {
                if (e.target && e.target.id === 'videoOsdPage') {
                    hearVideoPage(e.target);
                }
            }, true);
        }
        videoClosingFns.push(fn);
    }

    // Hears the video page closing out of the document (in it, the document's listener hears it). Once a page: the
    // same listener.
    function hearVideoPage(page) {
        page.addEventListener('viewbeforehide', videoPageClosingOutside, true);
    }

    function videoPageClosingOutside(e) {
        if (!document.documentElement.contains(e.currentTarget)) {
            videoPageClosing();
        }
    }

    function videoPageClosing() {
        callEach(videoClosingFns, [], 'the video page closing');
    }

    // Style rules that fixes add, all in one <style> element of this script's, made with the first. A fix scopes its
    // rules under a class of its own on <html>, there while it repairs, so its check can see Jellyfin's own layout by
    // taking that class off for a moment (withoutClass).
    var styleElement = null;

    function addStyle(css) {
        if (!styleElement) {
            styleElement = document.createElement('style');
            styleElement.setAttribute('data-web-client-fixes', '');
            (document.head || document.documentElement).appendChild(styleElement);
        }
        styleElement.appendChild(document.createTextNode(css + '\n'));
    }

    // Puts a style fix's rules on (its class, 'wcf-' + its id, on <html>) if it repairs: at the start, and again when a
    // watch sees the bug and brings the fix back. Whether they are on.
    function ruleOn(fix) {
        if (!repairing(fix)) {
            return false;
        }
        document.documentElement.classList.add('wcf-' + fix);
        return true;
    }

    // fn's result, worked out with the class off <html> and put back within the same script step: the page is never
    // drawn without it.
    function withoutClass(cls, fn) {
        var root = document.documentElement, had = root.classList.contains(cls);
        if (had) {
            root.classList.remove(cls);
        }
        try {
            return fn();
        } finally {
            if (had) {
                root.classList.add(cls);
            }
        }
    }

    // wrapper, put in place of original, given original's marks it hasn't itself (its own enumerable properties holding
    // a plain value: a flag, a name): the marks another script left on its wrapper of a shared method (to find it on
    // top, or not to wrap twice) stay where it looks, whichever of the two wrapped first. Not an object or function it
    // keeps there (the function it wrapped, say, for taking its wrapper off again): on WCF's wrapper that would take
    // WCF's off with it. Every wrapper a fix puts in place goes through here, at its assignment, and is counted: how
    // many of WCF's wrappers are stacked at a function (__wcfWraps, not enumerable, so no wrapper keeps it as a mark).
    // The fixes that step into one method share one wrapper (chainMethod), and the tests' wrapper guard holds each to one.
    function keepMarks(wrapper, original) {
        var wraps = 1;
        if (typeof original === 'function') {
            try {
                Object.keys(original).forEach(function (key) {
                    var mark = Object.getOwnPropertyDescriptor(original, key), value = mark.value;
                    if (!('value' in mark) || (value !== null && (typeof value === 'object' || typeof value === 'function')) ||
                        Object.prototype.hasOwnProperty.call(wrapper, key)) {
                        return;
                    }
                    Object.defineProperty(wrapper, key, mark);
                });
                wraps += original.__wcfWraps || 0; // after the marks: a function that won't say keeps them all the same
            } catch (e) { /* the wrapper works without them */ }
        }
        Object.defineProperty(wrapper, '__wcfWraps', { value: wraps, configurable: true });
        return wrapper;
    }

    // fn's result, with obj[name] answered by make(the method it had) while fn runs, put back as it was (obj's own, or
    // the one it inherits) when fn returns or throws.
    function whileSwapped(obj, name, make, fn) {
        var hadOwn = Object.prototype.hasOwnProperty.call(obj, name), original = obj[name];
        obj[name] = keepMarks(make(original), original);
        try {
            return fn();
        } finally {
            if (hadOwn) {
                obj[name] = original;
            } else {
                delete obj[name];
            }
        }
    }

    // Steps into obj[name], a method: make(method) gives the function that answers its calls from now on, method being
    // what answered them until now (the fixes that stepped in before, then the method as the script found it). However
    // many fixes step into it, obj[name] is wrapped once, by the first, while no other script wraps over that wrapper
    // (the root CLAUDE.md's "Scripts every device loads"): that wrapper calls the last fix's function, so the last fix
    // runs first, as stacked wrappers would. Its chain hangs on the wrapper itself, not in a list here, so an object
    // that goes (a query observer) takes its chain with it, and counts the fixes in it (links) for the tests' wrapper
    // guard. mark: set (true) on the wrapper, where tests look for it, and a fix may, not to step in twice. Whether obj
    // has that method.
    function chainMethod(obj, name, make, mark) {
        var current = obj && obj[name];
        if (typeof current !== 'function') {
            return false;
        }
        var chain = null;
        try {
            chain = current.__wcfChain;
        } catch (e) { /* another script's wrapper that won't say: not the script's */ }
        // Joined only while the chain's own wrapper is obj[name] itself: not one obj inherits (wrapped on its own, over
        // it), nor one another script's wrapper over it answers for (a Proxy reads through, a copy of its properties
        // carries it), wrapped over as stacked wrappers were, nor another method's that obj[name] holds too.
        if (!chain || chain.obj !== obj || chain.name !== name || chain.wrapper !== current) {
            var wrapper = function () {
                return chain.top.apply(this, arguments);
            };
            chain = { obj: obj, name: name, top: current, wrapper: wrapper, links: 0 };
            Object.defineProperty(wrapper, '__wcfChain', { value: chain }); // not enumerable: no wrapper keeps it as a mark
            obj[name] = keepMarks(wrapper, current);
        }
        chain.top = make(chain.top);
        chain.links++;
        if (mark) {
            try {
                chain.wrapper[mark] = true;
            } catch (e) { /* that mark copied from another script's wrapper, fixed there: as it is */ }
        }
        return true;
    }

    // Steps into obj[name], a method (usually a prototype's): the method runs as asked, then after(self, args, result),
    // whose failure the caller never sees; an answer from after other than undefined is returned in place of the
    // method's. mark: as chainMethod's; what: how a failure of after is listed (name if not given). Whether obj has that
    // method.
    function afterMethod(obj, name, mark, after, what) {
        return chainMethod(obj, name, function (method) {
            return function () {
                var result = method.apply(this, arguments);
                try { // not attempt(): one less call on these methods' every use
                    var answer = after(this, arguments, result);
                    if (answer !== undefined) {
                        return answer;
                    }
                } catch (e) {
                    hookFailed(what || name, e); // as the method answered
                }
                return result;
            };
        }, mark);
    }

    // Steps into obj[name], a method: before(self, args) runs first, whose failure the caller never sees, then the method
    // as asked, whose answer is the call's. what: as afterMethod's. Whether obj has that method.
    function beforeMethod(obj, name, before, what) {
        return chainMethod(obj, name, function (method) {
            return function () {
                try { // as afterMethod's
                    before(this, arguments);
                } catch (e) {
                    hookFailed(what || name, e); // the method runs all the same
                }
                return method.apply(this, arguments);
            };
        });
    }

    // Puts answer(self, value) in place of the getter of proto's property name, value being what that getter gives.
    // Whether proto has such a getter.
    function wrapGetter(proto, name, answer) {
        var desc = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!desc || typeof desc.get !== 'function') {
            return false;
        }
        var get = desc.get, wrapped = function () {
            var value = get.call(this);
            try {
                return answer(this, value);
            } catch (e) {
                hookFailed(name, e);
                return value; // as it came
            }
        };
        Object.defineProperty(proto, name, { get: keepMarks(wrapped, get), configurable: true, enumerable: desc.enumerable });
        return true;
    }

    // Ids as jellyfin-web and the server write them (with or without dashes); '' for none.
    function idOf(id) {
        return String(id || '').replace(/-/g, '').toLowerCase();
    }

    // The id of the user signed in on this page, as ApiClient has it; '' for nobody.
    function signedInUser() {
        var api = window.ApiClient;
        try {
            return String((api && typeof api.getCurrentUserId === 'function' && api.getCurrentUserId()) || '');
        } catch (e) {
            return '';
        }
    }

    // Whose page it is: the user signed in on it, or once they have signed out, still them until the next one signs in
    // (server-name's refusals come just after a sign-out). '' before anyone has signed in. The last one is the user of
    // jellyfin-web's last 'localusersignedin' (connectionManager.js onLocalUserSignIn: every sign-in, a saved one's at
    // page load too), heard only while a fix is being checked (noteSignIns).
    var lastSignedIn = '';

    function pageUser() {
        return signedInUser() || lastSignedIn;
    }

    function noteSignIns() {
        onTrigger('localusersignedin', function (obj, args, dispatch) {
            lastSignedIn = String((args && args[0] && args[0].Id) || '');
            return dispatch();
        });
    }

    // One of the signed-in user's settings as jellyfin-web's userSettings keeps it: in localStorage as '<user id><suffix>',
    // the id as ApiClient has it. null before anyone signs in, when unset, or where it can't be read.
    function userSetting(suffix) {
        try {
            var user = signedInUser();
            return user ? window.localStorage.getItem(user + suffix) : null;
        } catch (e) {
            return null;
        }
    }

    // The Android app: its NativeInterface bridge is in place before the page loads (LG's webOS app, which also has a
    // NativeShell, has none).
    function androidApp() {
        return !!window.NativeInterface;
    }

    // The layout jellyfin-web laid the page out in ('mobile', 'tv', ...), as the class it puts on <html>.
    function layoutIs(name) {
        return document.documentElement.classList.contains('layout-' + name);
    }

    // A route as the hash has it (#/details?id=1, or #!/details: /details).
    function routeOf(hash) {
        return String(hash || '').replace(/^#!?/, '').split('?')[0];
    }

    // ================================================================== shared: requests
    // Requests made with XMLHttpRequest (jellyfin-web's SDK, and the dashboard's own): each fn(xhr, method, url) hears
    // of every request as it is opened, all through one wrapper of open().
    var xhrOpenFns = null;

    function onXhrOpen(fn) {
        var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
        if (!proto || typeof proto.open !== 'function') {
            return;
        }
        if (!xhrOpenFns) {
            var fns = xhrOpenFns = [];
            beforeMethod(proto, 'open', function (self, args) {
                // as open() itself turns them into strings; one that can't be fails there the same way, the caller's
                // error and not a hook's, so it isn't listed
                var m, u;
                try {
                    m = String(args[0]).toUpperCase();
                    u = String(args[1]);
                } catch (e) {
                    return;
                }
                callEach(fns, [self, m, u], 'a request');
            });
        }
        xhrOpenFns.push(fn);
    }

    // Requests answered by the server, from jellyfin-web's API client (fetch: 12.4's pages) and from its SDK
    // (XMLHttpRequest: master's, and the newer pages'): each match(method, url) of onResponse's runs as a request is sent
    // and returns what to note, or nothing; done(noted, status, header, method, url) runs on its answer, header(name)
    // reading the answer's headers, ahead of Jellyfin's own handlers (fetch's are added after the wrapper returns;
    // XMLHttpRequest's load comes before the SDK, axios, settles on loadend). One fetch wrapper (wrapFetch) and one open()
    // listener for every fix that watches requests.
    var responseFns = null; // [{ match, done }]

    function notedBy(method, url) {
        var noted = null;
        for (var i = 0; i < responseFns.length; i++) {
            var value = attempt('a request (which fixes watch it)', responseFns[i].match, [method, url]);
            if (value) {
                (noted = noted || []).push({ done: responseFns[i].done, value: value });
            }
        }
        return noted;
    }

    function answered(noted, status, header, method, url) {
        for (var i = 0; i < noted.length; i++) {
            attempt('a request\'s answer', noted[i].done, [noted[i].value, status, header, method, url]);
        }
    }

    // jellyfin-web's fetches, through one wrapper of fetch put in place by the first fix that needs it: each
    // fn(input, init) of onFetchSend's runs as a request is made and may return the init to send instead (a copy: the
    // caller's own is left as it was); then onResponse's fixes hear of it; then each fn(input, init, result, send) of
    // onFetchResult's may return a promise to give the caller instead of fetch's (result), send() making the same
    // request again, heard by onResponse's fixes as the first was. On a browser without fetch (old TVs' Chrome),
    // jellyfin-web's polyfill is wrapped once it is set; it sends through XMLHttpRequest, whose open() inside the
    // wrapper (fetching) onResponse's listener leaves to the wrapper.
    var fetchSendFns = null, fetchResultFns = null, fetching = false;

    function wrapFetch() {
        if (!fetchSendFns) {
            fetchSendFns = [];
            fetchResultFns = [];
            if (typeof window.fetch === 'function') {
                fetchWrapper(window.fetch);
            } else {
                whenSet('fetch', function (f) {
                    if (typeof f === 'function') {
                        fetchWrapper(f);
                    }
                });
            }
        }
    }

    function fetchWrapper(f) {
        window.fetch = keepMarks(function (input, init) {
            var args = arguments;
            for (var i = 0; i < fetchSendFns.length; i++) {
                var changed = attempt('a fetch', fetchSendFns[i], [input, init]); // failing: sent as it was
                if (changed) {
                    init = changed;
                    args = [input, init];
                }
            }
            var send = function () {
                var sent;
                fetching = true;
                try {
                    sent = f.apply(window, args);
                } finally {
                    fetching = false;
                }
                try {
                    if (responseFns && sent && typeof sent.then === 'function') {
                        noteFetch(sent, input, init);
                    }
                } catch (e) { /* the request goes on as it was */ }
                return sent;
            };
            var result = send();
            for (var j = 0; j < fetchResultFns.length; j++) {
                result = attempt('a fetch\'s answer', fetchResultFns[j], [input, init, result, send]) || result;
            }
            return result;
        }, f);
    }

    function noteFetch(result, input, init) {
        var method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
        var url = typeof input === 'string' ? input : String((input && input.url) || input);
        var noted = notedBy(method, url);
        if (noted) {
            result.then(function (response) {
                if (response) {
                    answered(noted, response.status, function (name) {
                        return response.headers && typeof response.headers.get === 'function' ? response.headers.get(name) : null;
                    }, method, url);
                }
            }, noop);
        }
    }

    function onFetchSend(fn) {
        wrapFetch();
        fetchSendFns.push(fn);
    }

    function onFetchResult(fn) {
        wrapFetch();
        fetchResultFns.push(fn);
    }

    // A request header's value in fetch's headers (a Headers object, [name, value] pairs or a plain object), or null.
    function headerOf(headers, name) {
        if (!headers || typeof headers !== 'object') {
            return null;
        }
        if (typeof headers.get === 'function') {
            return headers.get(name);
        }
        if (Array.isArray(headers)) {
            for (var i = 0; i < headers.length; i++) {
                if (headers[i] && String(headers[i][0]).toLowerCase() === name) {
                    return String(headers[i][1]);
                }
            }
            return null;
        }
        for (var key in headers) {
            if (Object.prototype.hasOwnProperty.call(headers, key) && key.toLowerCase() === name) {
                return String(headers[key]);
            }
        }
        return null;
    }

    // An XMLHttpRequest's load, for the fixes that noted it as it was opened.
    function xhrLoaded() {
        var xhr = this;
        if (xhr.__wcfNoted) {
            answered(xhr.__wcfNoted, xhr.status, function (name) {
                return typeof xhr.getResponseHeader === 'function' ? xhr.getResponseHeader(name) : null;
            }, xhr.__wcfMethod, xhr.__wcfUrl);
        }
    }

    function onResponse(match, done) {
        if (!responseFns) {
            responseFns = [];
            wrapFetch();
            onXhrOpen(function (xhr, method, url) {
                xhr.__wcfNoted = fetching ? null : notedBy(method, url);
                xhr.__wcfMethod = method;
                xhr.__wcfUrl = url;
                if (xhr.__wcfNoted && !xhr.__wcfHeard) {
                    xhr.__wcfHeard = true;
                    xhr.addEventListener('load', xhrLoaded);
                }
            });
        }
        responseFns.push({ match: match, done: done });
    }

    // ================================================================== shared: waiting for jellyfin-web's objects
    // Calls fn as soon as window[name] is set: at once if it already is, else from the assignment itself (a one-off
    // setter that turns back into a plain property at the first value that isn't empty: null or undefined first is kept
    // as it is, and waited past). Saves polling for globals jellyfin-web and the app set as they start.
    var waiting = {}; // name -> callbacks waiting for it (several fixes may wait for the same global)

    function whenSet(name, fn) {
        if (window[name]) {
            fn(window[name]);
            return;
        }
        if (waiting[name]) {
            waiting[name].push(fn);
            return;
        }
        var desc = Object.getOwnPropertyDescriptor(window, name);
        if (desc && !desc.configurable) {
            return;
        }
        waiting[name] = [fn];
        var empty = desc ? desc.value : undefined;
        Object.defineProperty(window, name, {
            configurable: true,
            enumerable: true,
            get: function () { return empty; },
            set: function (value) {
                if (!value) {
                    empty = value;
                    return;
                }
                Object.defineProperty(window, name, { value: value, writable: true, configurable: true, enumerable: true });
                var fns = waiting[name];
                delete waiting[name];
                callEach(fns, [value], 'window.' + name);
            }
        });
    }

    // One of jellyfin-web's objects that isn't a global (playbackManager, the query cache): the first fn waiting for it
    // starts look(found), which calls found(object) once it has it; then each waiting fn(object) runs, and any later one
    // at once. W.found[flag] says it was found, for checking on a device.
    function waitFor(flag, what, look) {
        var value = null, waiters = null;
        return function (fn) {
            if (value) {
                fn(value);
                return;
            }
            if (waiters) {
                waiters.push(fn);
                return;
            }
            waiters = [fn];
            look(function (found) {
                value = found;
                W.found[flag] = true;
                var fns = waiters;
                waiters = [];
                callEach(fns, [found], what);
            });
        };
    }

    // ================================================================== shared: playback: playbackManager, its players, media elements
    // ------------------------------------------------------------------ playback: playbackManager and its events

    // jellyfin-web's playbackManager (foundPm, once found). The Android app hands it out as
    // NavigationHelper.playbackManager. Browsers don't expose it, but jellyfin-web's own components subscribe to its
    // events through window.Events (library pages, the header) before anyone can press play: the first object
    // subscribed to that looks like it is the one. Events.on is wrapped only until it is found.
    var foundPm = null;

    function isPlaybackManager(o) {
        return !!o && typeof o.play === 'function' && typeof o.getCurrentPlayer === 'function' && typeof o.getPlayerState === 'function';
    }

    var withPlaybackManager = waitFor('playbackManager', 'playbackManager', function (found) {
        var take = function (pm) {
            if (!foundPm && isPlaybackManager(pm)) {
                foundPm = pm;
                found(pm);
            }
        };
        // The app's NavigationPlugin sets window.NavigationHelper, then its playbackManager: looked at right after.
        if (androidApp()) {
            whenSet('NavigationHelper', function () {
                setTimeout(function () { take(window.NavigationHelper && window.NavigationHelper.playbackManager); }, 0);
            });
        }
        whenSet('Events', function (ev) {
            if (foundPm || typeof ev.on !== 'function') {
                return;
            }
            var on = ev.on;
            var watched = function (obj) {
                if (foundPm || isPlaybackManager(obj)) {
                    if (ev.on === watched) {
                        ev.on = on; // found: no more looking
                    }
                    take(obj);
                }
                return on.apply(this, arguments);
            };
            ev.on = keepMarks(watched, on);
        });
    });

    // Subscribes to one of jellyfin-web's events (of playbackManager, a player, the API client, the document), through
    // window.Events once jellyfin-web has set it. fn failing is listed and stops nothing: jellyfin-web's trigger runs the
    // listeners without a try (src/utils/events.ts), so a throw would skip Jellyfin's listeners after it and reach the
    // code that fired the event.
    function onPlaybackEvent(pm, type, fn) {
        whenSet('Events', function (ev) {
            if (typeof ev.on === 'function') {
                ev.on(pm, type, function () {
                    try {
                        return fn.apply(this, arguments);
                    } catch (e) {
                        hookFailed('a listener of ' + type, e); // not onTrigger's 'the event …': the others ran
                        return undefined;
                    }
                });
            }
        });
    }

    // fn(player) as playbackManager announces each player starting an item (playbackstart), for the fixes that step into
    // a player as it first plays: one listener for them all. A fix failing there leaves the item playing all the same.
    var playerStartFns = null;

    function onPlayerStart(fn) {
        if (!playerStartFns) {
            playerStartFns = [];
            withPlaybackManager(function (pm) {
                onPlaybackEvent(pm, 'playbackstart', function (e, player) {
                    callEach(playerStartFns, [player], 'a player starting');
                });
            });
        }
        playerStartFns.push(fn);
    }

    // fn(player) for each plugin pluginManager registers (any kind: fn picks the players it wants), once Jellyfin's own
    // listeners have had it (playbackManager's makes a player local), and for a player registered before the fixes
    // were, at its items' starts (onPlayerStart). fn may see a player again: it wraps it once.
    function onEachPlayer(fn) {
        onTrigger('registered', function (obj, args, dispatch) {
            var result = dispatch();
            fn(args && args[0]); // failing, the player as Jellyfin has it (listed by onTrigger)
            return result;
        });
        onPlayerStart(fn);
    }

    // call()'s answer, done() running once it has settled: at once when call() throws or answers anything but a promise,
    // else as the promise settles, either way. For wrappers of playbackManager's play and stop.
    function afterSettling(call, done) {
        var result;
        try {
            result = call();
        } catch (e) {
            done();
            throw e;
        }
        if (result && typeof result.then === 'function') {
            result.then(done, done);
        } else {
            done();
        }
        return result;
    }

    // ------------------------------------------------------------------ playback: Jellyfin's players and media elements

    // Jellyfin's own local players, the only ones the fixes act on: jellyfin-web's (its audio and video players, and those
    // for photos, books, PDFs, comics and YouTube), Jellyfin Desktop's (mpv), the Android app's (ExoPlayer, an external
    // app), the iOS app's (its native audio and video players, jellyfin-expo's NativeAudioPlayer and NativeVideoPlayer)
    // and the Xbox app's (its native video player, Windows' MediaPlayer or VLC, jellyfin-xbox's winuwp.js). Another
    // plugin's player (one for books, say) fixes Jellyfin's bugs for itself, and is left alone: the plugins split by
    // player, neither looking for the other.
    var JELLYFIN_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'photoplayer', 'bookplayer', 'pdfplayer', 'comicsplayer',
        'youtubeplayer', 'mpvaudioplayer', 'mpvvideoplayer', 'exoplayer', 'externalplayer', 'expoaudioplayer',
        'expovideoplayer', 'uwpmediaplayervideoplayer', 'uwpvlcvideoplayer'];

    function jellyfinPlayer(player) {
        return !!player && !!player.isLocalPlayer && JELLYFIN_PLAYERS.indexOf(player.id) >= 0;
    }

    // One of Jellyfin's own players whose queue playbackManager runs (enableLocalPlaylistManagement: no getPlaylist).
    function queuedPlayer(player) {
        return jellyfinPlayer(player) && typeof player.getPlaylist !== 'function';
    }

    // jellyfin-web's own audio and video players.
    function webPlayer(player) {
        return !!player && (player.id === 'htmlaudioplayer' || player.id === 'htmlvideoplayer');
    }

    function currentPlayer(pm) {
        try {
            return pm.getCurrentPlayer() || null;
        } catch (e) {
            return null;
        }
    }

    // Whether a media element has media loaded: its src attribute, or a source it picked itself (from <source> children)
    // and still holds. currentSrc alone doesn't say: jellyfin-web empties an element by setting src to '' and removing the
    // attribute (htmlMediaHelper's resetSrc, at every stop), and Chromium keeps the old address in currentSrc (an empty src
    // fails before a new one is chosen), with nothing loaded (networkState empty or no source).
    function hasSource(el) {
        if (el.getAttribute('src')) {
            return true;
        }
        return !!el.currentSrc && (el.networkState === 1 || el.networkState === 2); // NETWORK_IDLE, NETWORK_LOADING
    }

    // Whether it plays: media loaded, neither paused nor ended.
    function elementPlays(el) {
        return hasSource(el) && !el.paused && !el.ended;
    }

    // Whether an audio or video element on the page passes test (hasSource, elementPlays).
    function anyMedia(test) {
        return Array.prototype.some.call(document.querySelectorAll('audio, video'), test);
    }

    // Whether el is one of Jellyfin's own media elements: jellyfin-web's audio player's <audio class="mediaPlayerAudio">
    // (htmlAudioPlayer createMediaElement) or its video player's <video class="htmlvideoplayer">. Another plugin's
    // player plays in an element of its own, which the fixes leave alone.
    function jellyfinMedia(el) {
        return !!el && typeof el.matches === 'function' && el.matches('audio.mediaPlayerAudio, video.htmlvideoplayer');
    }

    // Where playbackManager reads the player to be, in which item, and whether paused.
    function readPosition(pm, player) {
        try {
            var st = pm.getPlayerState(player);
            return { ticks: st.PlayState.PositionTicks || 0, item: (st.NowPlayingItem && st.NowPlayingItem.Id) || null, paused: !!st.PlayState.IsPaused };
        } catch (e) {
            return null;
        }
    }

    // A play that reloads the item playing: playbackManager's changeStream (a quality, audio or burned-in subtitle change,
    // a seek the stream can't make, the retry after an error) hands the same item's new stream to player.play through
    // setSrcIntoPlayer, the one play whose streamInfo has resetSubtitleOffset false.
    function isReload(streamInfo) {
        return !!streamInfo && streamInfo.resetSubtitleOffset === false;
    }

    // Whether a stream is one the server opened for this play before the player's play (a Live TV channel:
    // playbackmanager.js v12.4 lines 3023-3027). The server closes it only at a stop report, its transcode's end or the
    // session's (SessionManager.cs v12.4 lines 317 and 1153): a play refused or withheld reports nothing, and leaves it
    // open, its tuner held (seen live on 12.4: a channel picked while a song played, Stop before it started; the
    // tuner's connection stayed open until the server stopped). So an item with one is left to play, as Jellyfin has
    // it, a Stop before it lost: first or not, refused or under way (next-stop: heldPlay, nextPlay).
    function liveStream(streamInfo) {
        return !!(streamInfo && streamInfo.liveStreamId); // createStreamInfo: its media source's LiveStreamId (line 2858)
    }

    // Whether playbackManager has marked the stream player holds as ended (playbackmanager.js v12.4 line 3569): from an
    // item's end, or a Stop, until that player is given another stream or let go.
    function streamEnded(player) {
        return !!player && !!player.streamInfo && !!player.streamInfo.ended;
    }

    // The player a nextTrack naming player, or none, is a user's Next for: one of Jellyfin's own whose queue
    // playbackManager runs, its item not ended (Jellyfin's own nextTrack comes after an item's end, 3599), outside
    // SyncPlay; null for any other nextTrack, and for an item with no Id (a trailer from the web), whose end Jellyfin
    // doesn't mark (3563).
    function usersNext(pm, player) {
        var p = player || pm.getCurrentPlayer();
        if (pm.syncPlayEnabled || !queuedPlayer(p) || streamEnded(p) || (p.streamInfo && !streamItem(p.streamInfo))) {
            return null;
        }
        return p;
    }

    // The item a stream plays (its Id), if it has one.
    function streamItem(streamInfo) {
        return (streamInfo && streamInfo.item && streamInfo.item.Id) || null;
    }

    // A player's hls.js, ended and off the player. Its destroy can throw (jellyfin-web guards the call,
    // htmlMediaHelper.js v12.4 234-245).
    function endHls(player, hls) {
        if (player._hlsPlayer === hls) {
            player._hlsPlayer = null;
        }
        attempt('a player\'s play', hls.destroy.bind(hls), []);
    }

    // A load playbackManager has no more, torn down with no 'stopped': the player's destroy, and before it the hls.js
    // that the audio player's destroy leaves running (htmlAudioPlayer/plugin.js v12.4 270-273; its stop ends it,
    // htmlMediaHelper.js 347). Under an emptied element that one meets an error, recovers from it
    // (handleHlsJsMediaError, 79-110) and plays the song on, with no player for a Stop to reach (seen live on 12.4).
    function tearDown(player) {
        if (player._hlsPlayer) {
            endHls(player, player._hlsPlayer);
        }
        player.destroy();
    }

    // A <video> out of the page, of a load a stop ended.
    // 1. Never heard again, and nothing of it answered on the player's next item: paused, muted, its autoplay off, and
    //    the player's error listener off it (playWithPromise puts it on once the element plays, htmlMediaHelper.js
    //    v12.4 211-213, after the stop's destroy took it off).
    // 2. Its hls.js, if that load made one that still feeds it (htmlVideoPlayer/plugin.js v12.4 567-582; the one
    //    noteHls put on it, else the player's): destroyed, and taken off the player if it is still there. Nobody
    //    else ends it once the player has begun another play.
    // 3. Emptied (as the player's destroy empties an element it still has), which ends its loading: always after step
    //    2, whether the destroy threw or not; without it, only when the source is a file's. A blob: source whose
    //    hls.js wasn't found is left as step 1 made it: emptying it under a running hls.js makes errors.
    function silence(video, player) {
        video.pause();
        video.muted = true;
        video.autoplay = false;
        if (typeof player.onError === 'function') {
            video.removeEventListener('error', player.onError);
        }
        var hls = video.__wcfHls || player._hlsPlayer, own = !!hls && hls.media === video;
        if (own) {
            endHls(player, hls);
        }
        if (own || String(video.currentSrc || '').indexOf('blob:') !== 0) {
            video.removeAttribute('src');
            video.load();
        }
    }

    // The element one of jellyfin-web's two players has in the page.
    function loadElement(player) {
        return document.querySelector(player.id === 'htmlvideoplayer' ? '.videoPlayerContainer video' : '.mediaPlayerAudio');
    }

    // The element of an ended load (load, if there is one), given its source after the stop took it out
    // of the page (the play was waiting for it): out of the player's reach, and it would play there.
    function silenceOrphan(player, load) {
        var el = load && load.el;
        if (el && !el.isConnected && hasSource(el)) {
            silence(el, player);
        }
    }

    // The tracks and bitrate playbackManager keeps on a player for its stream (getPlayerData returns the player
    // itself): what changeStream asks the server for at the next change, and what the menus and progress reports show.
    // setOnly: only those it holds (none for one left to the server, whose default plays).
    var STREAM_TRACKS = ['audioStreamIndex', 'subtitleStreamIndex', 'secondarySubtitleStreamIndex'];
    var STREAM_CHOICES = STREAM_TRACKS.concat('maxStreamingBitrate');

    function streamChoices(player, setOnly) {
        var choices = {};
        STREAM_CHOICES.forEach(function (key) {
            if (!setOnly || (player[key] !== undefined && player[key] !== null)) {
                choices[key] = player[key];
            }
        });
        return choices;
    }

    function putStreamChoices(player, choices) {
        if (choices) {
            Object.keys(choices).forEach(function (key) {
                player[key] = choices[key];
            });
        }
    }

    // ------------------------------------------------------------------ playback: hooks into plays and events

    // run(step) (a fix's handler), step() handing on to next() (Jellyfin's own, or the handler before): the handler
    // failing goes on as if that fix weren't there, listed as what: before it calls step(), next() then; after, step()'s
    // answer. Only next()'s own error reaches the caller. For onPlay and onTrigger.
    function handOver(what, run, next) {
        var called = false, threw = false, error, result;
        var step = function () {
            called = true;
            threw = false;
            try {
                return (result = next());
            } catch (x) {
                threw = true;
                error = x;
                throw x;
            }
        };
        try {
            return run(step);
        } catch (e) {
            if (threw && Object.is(e, error)) {
                throw e; // next()'s own
            }
            hookFailed(what, e);
            if (threw) {
                throw error;
            }
            return called ? result : step();
        }
    }

    // A player's play(streamInfo), as playbackManager hands it each stream (the app's ExoPlayer: play(options), the
    // items it plays itself): each fix that steps into it does so once per player (mark: set on the player), every fix
    // through the player's one wrapper of it (chainMethod; a second one over another script's wrapper put in between).
    // handler(streamInfo, play, player) runs for each play, play() being the play before it (Jellyfin's own, or an
    // earlier fix's part) for that very call; the handler's answer is the play's. A later fix's handler runs first. A
    // handler failing lets the play go on as if that fix weren't there (handOver). Whether it stepped in now.
    function onPlay(player, mark, handler) {
        if (!player || typeof player.play !== 'function' || player[mark]) {
            return false;
        }
        player[mark] = true;
        return chainMethod(player, 'play', function (before) {
            return function () {
                var self = this, args = arguments;
                return handOver('a player\'s play', function (play) {
                    return handler(args[0], play, player);
                }, function () {
                    return before.apply(self, args);
                });
            };
        });
    }

    // A play's answer (result, a promise), unless withheld() says as it comes that Jellyfin isn't to have it: then none
    // ever does.
    function answerUnless(result, withheld) {
        if (!result || typeof result.then !== 'function') {
            return result;
        }
        return result.then(function (v) {
            return withheld() ? new Promise(noop) : v;
        }, function (e) {
            if (withheld()) {
                return new Promise(noop);
            }
            throw e;
        });
    }

    // Whether anything listens to obj's type events (jellyfin-web's Events keeps the listeners in obj._callbacks).
    function listening(obj, type) {
        var list = obj && obj._callbacks && obj._callbacks[type];
        return !!list && list.length > 0;
    }

    // jellyfin-web's event dispatch, Events.trigger (src/utils/events.ts): every module triggers through the one Events
    // object that window.Events also holds, so a change to its trigger reaches them all. The fixes that step into one
    // event type's dispatch share one wrapper, put in place by the first of them: handler(obj, args, dispatch) runs for
    // that type, dispatch() being Jellyfin's own trigger for that very call, and every other event goes to Jellyfin's
    // trigger unchanged. Put in place once jellyfin-web sets window.Events (whenSet); never where it has no trigger. A
    // second handler for a type runs first, its dispatch() going on to the one before.
    // A handler's own failure must never reach the code that fired the event: Jellyfin fires some of these inside its
    // own promise chains (playbackManager moving to the next episode), where a throw rejects the play and shows "There
    // was an error processing the request". So each handler fails as if it weren't there (handOver): the event goes
    // on to the handler before it, or Jellyfin's own trigger, and only an error out of Jellyfin's own listeners goes on
    // as it would. A handler that runs the listeners itself, without dispatch(), must not throw after that.
    var triggerHandlers = Object.create(null), triggerWrapper = null;

    function onTrigger(type, handler) {
        whenSet('Events', function (ev) {
            addTrigger(ev, type, handler);
        });
    }

    function addTrigger(ev, type, handler) {
        if (typeof ev.trigger !== 'function') {
            return;
        }
        if (!triggerWrapper) {
            var original = ev.trigger;
            triggerWrapper = ev.trigger = keepMarks(function (obj, eventType, args) {
                var handle = triggerHandlers[eventType];
                if (!handle) {
                    return original.apply(this, arguments);
                }
                var self = this, call = arguments;
                return handle(obj, args, function () {
                    return original.apply(self, call);
                });
            }, original);
        }
        var before = triggerHandlers[type], what = 'the event ' + type;
        triggerHandlers[type] = function (obj, args, dispatch) { // each handler on its own (handOver)
            return handOver(what, function (next) {
                return handler(obj, args, next);
            }, !before ? dispatch : function () {
                return before(obj, args, dispatch);
            });
        };
    }

    // ================================================================== shared: the query cache
    // jellyfin-web's query cache (TanStack Query, 12.x). Not a global: it is the `client` prop of the provider at the top
    // of the React tree rendered into #reactRoot. The container keeps the root fiber React made it with; the tree on
    // screen hangs off that fiber's FiberRoot (stateNode.current, which every render swaps), so the provider is found
    // there within a few fibers as soon as React's first render fills #reactRoot (watched for that; given up after a
    // minute or so of changes without it).
    function findQueryClient(root) {
        var key = root ? Object.keys(root).filter(function (k) { return k.indexOf('__reactContainer$') === 0; })[0] : null;
        var top = key ? root[key] : null;
        var queue = top ? [(top.stateNode && top.stateNode.current) || top] : [], seen = 0;
        while (queue.length && seen < 500) {
            var fiber = queue.shift();
            seen++;
            var client = fiber && fiber.memoizedProps && fiber.memoizedProps.client;
            if (client && (typeof client.query === 'function' || typeof client.fetchQuery === 'function') && typeof client.getQueryCache === 'function' && typeof client.invalidateQueries === 'function') {
                return client;
            }
            if (fiber && fiber.child) {
                queue.push(fiber.child);
            }
            if (fiber && fiber.sibling) {
                queue.push(fiber.sibling);
            }
        }
        return null;
    }

    var withQueryClient = waitFor('queryClient', 'the query cache', function (found) {
        var observer = null, looks = 0;
        var look = function () {
            var client = findQueryClient(document.getElementById('reactRoot'));
            if (!client) {
                if (++looks > 300 && observer) {
                    observer.disconnect();
                    say('jellyfin-web\'s query cache was not found');
                }
                return false;
            }
            if (observer) {
                observer.disconnect();
            }
            found(client);
            return true;
        };
        if (look() || typeof MutationObserver !== 'function') {
            return;
        }
        observer = new MutationObserver(look);
        observer.observe(document.getElementById('reactRoot') || document.documentElement, { childList: true, subtree: true });
    });

    // How long Jellyfin counts an answer fresh and acts on a watch-status change, which home-rows and random-sort judge
    // it by.
    var JELLYFIN_STALE_TIME = 60000; // jellyfin-web's queryClient default, where the query or the client can't say
    var USER_DATA_JUDGE_AFTER = 1500; // Jellyfin's time to mark queries stale after a UserDataChanged message
    var PAGE_LOADED = Date.now(); // an answer from before this was saved before the page loaded (this script runs first)

    // The client's default staleTime, as its options have it.
    function defaultStaleTime(client) {
        try {
            return client.getDefaultOptions().queries.staleTime;
        } catch (e) {
            return JELLYFIN_STALE_TIME;
        }
    }

    // The staleTime that options (a query's, or an observer's) give query q, worked out where it is a function
    // (undefined where it fails); undefined where they set none.
    function staleTimeIn(options, q) {
        var t = options ? options.staleTime : undefined;
        if (typeof t === 'function') {
            try {
                t = t(q);
            } catch (e) {
                t = undefined;
            }
        }
        return t;
    }

    // fn(filters) each time queries are marked stale through the client (its invalidateQueries: Jellyfin's handlers and
    // buttons, other fixes' calls), before they are; a function it returns runs once they are. One wrapper for every
    // fix; a fix's own calls that no fix is to hear go round it (ownInvalidate).
    var invalidateFns = null, clientInvalidate = null;

    function onInvalidate(client, fn) {
        if (!invalidateFns) {
            invalidateFns = [];
            clientInvalidate = client.invalidateQueries;
            client.invalidateQueries = keepMarks(function (filters) {
                var what = 'the query cache refreshing';
                var afters = invalidateFns.map(function (f) {
                    return attempt(what, f, [filters]); // failing, that fix hears nothing of this call
                });
                var result = clientInvalidate.apply(this, arguments);
                callEach(afters.filter(function (after) { return typeof after === 'function'; }), [], what);
                return result;
            }, clientInvalidate);
        }
        invalidateFns.push(fn);
    }

    // A fix marking queries stale itself: through the client's own invalidateQueries, which no fix's onInvalidate hears.
    function ownInvalidate(client, filters) {
        return (clientInvalidate || client.invalidateQueries).call(client, filters);
    }

    // fn(userId, list, byId) at each UserDataChanged message (the server's word that a user's played, position or
    // favourite changed), heard on jellyfin-web's own websocket subscription (apiClient.subscribe) through one
    // subscription for every fix: list, the message's user data; byId, item id (idOf) -> the user data naming it. The
    // subscription is window.ApiClient's, made as it is set; switching server sets another (ServerConnections'
    // setLocalApiClient, whose messages jellyfin-web's own handlers follow as useApi changes): hearUserData(window.ApiClient)
    // moves it to the one set now, from each fix listening (as a home row or a Random view loads).
    var userDataFns = null, userDataClient = null, userDataStop = null;

    function onUserDataChanged(fn) {
        if (!userDataFns) {
            userDataFns = [];
            whenSet('ApiClient', hearUserData);
        }
        userDataFns.push(fn);
    }

    function hearUserData(apiClient) {
        if (!userDataFns || !apiClient || apiClient === userDataClient || typeof apiClient.subscribe !== 'function') {
            return; // no fix listening, heard already, or no messages to hear
        }
        var stop = userDataStop;
        userDataClient = apiClient;
        userDataStop = null;
        try {
            if (stop) {
                stop(); // the server before's: its user's messages are another user's
            }
        } catch (e) { /* its socket gone already */ }
        try {
            var unsubscribe = apiClient.subscribe(['UserDataChanged'], function (msg) {
                var data = msg && msg.Data, list = data && data.UserDataList, byId = {};
                if (!data || !Array.isArray(list) || !data.UserId) {
                    return;
                }
                list.forEach(function (u) {
                    if (u && u.ItemId) {
                        byId[idOf(u.ItemId)] = u;
                    }
                });
                callEach(userDataFns, [data.UserId, list, byId], 'user data changing');
            });
            userDataStop = typeof unsubscribe === 'function' ? unsubscribe : null;
        } catch (e) { /* no messages heard */ }
    }

    // A query in the cache: by its hash where the cache looks that up (queryCache.get), else by its key.
    function cachedQuery(cache, hash, key) {
        return hash !== undefined && typeof cache.get === 'function' ? cache.get(hash) : cache.find({ queryKey: key, exact: true });
    }

    // The query the cache holds under a query's key now (itself, another made since it was removed, or none).
    function cachedNow(cache, query) {
        return cachedQuery(cache, query.queryHash, query.queryKey);
    }

    // Whether a page shows a query: something of jellyfin-web's (a useQuery's observer) watches it.
    function watched(q) {
        return typeof q.getObserversCount === 'function' && q.getObserversCount() > 0;
    }

    // The user-scoped queries (['User', id, ...]) with an answer cached that test(key) picks: of one user, given their id.
    function userQueries(client, userId, test) {
        var user = userId === undefined ? null : idOf(userId);
        try {
            return client.getQueryCache().findAll({ queryKey: ['User'] }).filter(function (q) {
                return test(q.queryKey) && q.state && q.state.status === 'success' && (user === null || idOf(q.queryKey[1]) === user);
            });
        } catch (e) {
            return [];
        }
    }

    // Jellyfin is getting the query anew, or has marked it stale for that.
    function refreshing(q) {
        return q.state.isInvalidated || q.state.fetchStatus === 'fetching';
    }

    // A query's key as the server log names it: its words, without the user and item ids.
    function keyWords(key) {
        return (Array.isArray(key) ? key : [key]).filter(function (k) {
            return typeof k === 'string' && !/^[0-9a-f]{32}$/.test(idOf(k));
        }).join(' ') || 'a query';
    }

    // The modern library page's items (12.x): LibraryProvider (apps/modern/features/libraries/hooks/useLibrary.tsx),
    // mounted once for the whole modern app (AppLayout.tsx; the legacy and TV layouts have none), loads the view shown
    // through one useQuery (useGetItemsViewByType), keyed ['User', <user id>, 'Items', <library id>, 'ViewByType', <view
    // type>, { itemType, libraryViewSettings }], the view's settings (sort, filters, page, view mode, image type) being
    // kept in localStorage under '<view type> - <settings key>' (getSettingsKey): the view type 'movies' where it is
    // undefined (off the library pages, the query disabled); the settings key (useCurrentTab) 'livetv' where the URL's
    // collectionType is livetv (Live TV from the menu), else the library id. libraryView(key): { view: that
    // localStorage name, type: the view type, settings } for such a key, else null.
    function libraryView(key) {
        var last = Array.isArray(key) && key.length === 7 && key[0] === 'User' && key[2] === 'Items' && key[4] === 'ViewByType' ? key[6] : null;
        var settings = last && typeof last === 'object' ? last.libraryViewSettings : null;
        if (!settings || typeof settings !== 'object') {
            return null;
        }
        var place = /[?&]collectionType=livetv(&|$)/.test(window.location.hash) ? 'livetv' : key[3];
        return { view: (key[5] || 'movies') + ' - ' + place, type: key[5], settings: settings };
    }

    // fn(event) at each of the query cache's events (TanStack's: a query added or removed, updated with its action, an
    // observer added or removed), through one subscription for every fix. A fix failing there leaves jellyfin-web's own
    // handling to go on.
    var cacheEventFns = null;

    function onCacheEvent(client, fn) {
        if (!cacheEventFns) {
            var cache = client.getQueryCache();
            if (!cache || typeof cache.subscribe !== 'function') {
                return;
            }
            cacheEventFns = [];
            cache.subscribe(function (event) {
                if (event) {
                    callEach(cacheEventFns, [event], 'the query cache');
                }
            });
        }
        cacheEventFns.push(fn);
    }

    // fn(query, view, beforeView, observer) each time a library view's query gets an observer: LibraryProvider's one
    // observer moving to it as the provider's key changes (beforeView: the library view it was on), or a new observer's
    // first query (beforeView: null; the provider mounting reads the view's saved settings at once). Heard on the
    // query cache's observerAdded, through one listener for every fix.
    var viewMoveFns = null;

    function onLibraryViewMove(client, fn) {
        if (!viewMoveFns) {
            viewMoveFns = [];
            onCacheEvent(client, function (event) {
                var observer = event.type === 'observerAdded' ? event.observer : null;
                var view = observer && event.query ? libraryView(event.query.queryKey) : null;
                var before = view ? observer.__wcfLibraryQuery || null : null;
                if (!view || before === event.query) {
                    return; // another query's, or the same observer subscribing again
                }
                observer.__wcfLibraryQuery = event.query;
                callEach(viewMoveFns, [event.query, view, before && libraryView(before.queryKey), observer], 'a library view moving');
            });
        }
        viewMoveFns.push(fn);
    }

    // fn(view, beforeView, observer, options) as LibraryProvider renders a library view other than the one its observer
    // is on. useQuery (useBaseQuery) makes the observer once and, at each render, asks it for the result to show
    // (getOptimisticResult(options), which builds that render's query), moving it onto that query with setOptions only in
    // the effect after the render: so the observer's query (getCurrentQuery) is still the one shown until then
    // (beforeView), and fn runs before the cache is asked for the new one. Also once as the observer is found (beforeView
    // null, options the observer's), after a render: as it subscribes to its first query (onLibraryViewMove), the
    // provider mounting (it reads the view's saved settings at once), or, where it subscribed before the query cache was
    // found (React can run its effects in the task that filled #reactRoot), among the library views' queries' observers
    // as it is found; and to a fn added after that, as it is added.
    var viewRenderFns = null, libraryObserver = null;

    function onLibraryRender(client, fn) {
        if (!viewRenderFns) {
            viewRenderFns = [];
            var found = function (query, view, beforeView, observer) {
                if (observer.__wcfRenders || typeof observer.getOptimisticResult !== 'function' || typeof observer.getCurrentQuery !== 'function') {
                    return; // heard at its renders already, or an observer of another shape
                }
                observer.__wcfRenders = true;
                beforeMethod(observer, 'getOptimisticResult', function (self, args) {
                    var options = args[0], shown = self.getCurrentQuery();
                    var next = shown && options && options.queryHash !== shown.queryHash ? libraryView(options.queryKey) : null;
                    if (next) {
                        callEach(viewRenderFns, [next, libraryView(shown.queryKey), self, options], 'a library view');
                    }
                });
                libraryObserver = observer;
                callEach(viewRenderFns, [view, null, observer, observer.options], 'a library view');
            };
            onLibraryViewMove(client, found);
            client.getQueryCache().findAll({ queryKey: ['User'] }).forEach(function (q) {
                var view = libraryView(q.queryKey);
                (view && Array.isArray(q.observers) ? q.observers : []).forEach(function (observer) {
                    found(q, view, null, observer);
                });
            });
        }
        viewRenderFns.push(fn);
        if (libraryObserver) {
            callEach([fn], [libraryView(libraryObserver.getCurrentQuery().queryKey), null, libraryObserver, libraryObserver.options], 'a library view');
        }
    }

    // ================================================================== shared: the Chromecast player
    // jellyfin-web's Chromecast player (plugins/chromecastPlayer/plugin.js), where Jellyfin loads it (Chromium browsers,
    // the Android app). Not a global: it announces each CastPlayer it makes (one for each sign-in) with a
    // 'chromecastloaded' event on document, whose detail.player is the ChromecastPlayer that playbackManager knows and
    // its _castPlayer the CastPlayer holding the session; Jellyfin's own handlers are added just after. fn(player,
    // castPlayer) runs for each, so a fix marks what it has hooked.
    var castFns = null;
    var CAST_ACTIVE = 1; // a CastPlayer's deviceState while its session is connected (DEVICE_STATE.ACTIVE)

    function withCastPlayer(fn) {
        if (!castFns) {
            castFns = [];
            document.addEventListener('chromecastloaded', function (e) {
                var player = e && e.detail && e.detail.player, cast = player && player._castPlayer;
                if (!cast || typeof cast !== 'object') {
                    return;
                }
                W.found.castPlayer = true;
                callEach(castFns, [player, cast], 'the Chromecast player');
            });
        }
        castFns.push(fn);
    }

    // ================================================================== shared: Web Audio
    // The Web Audio contexts that route one of Jellyfin's own media elements (jellyfinMedia, as createMediaElementSource's
    // argument): jellyfin-web's audio player makes one with audio normalization on (htmlAudioPlayer addGainElement), and
    // so does audio-route. A context another plugin routes an element of its own through is left out: its player, and
    // its audio, are its own to look after. Hooked before jellyfin-web starts; every call goes on to the method as it was
    // (another plugin's wrapper too, made before this one or after it), and each fn(ctx, el, first) given to onAudioRoute
    // hears of every one of Jellyfin's elements routed, first saying it is ctx's first, and one failing can't reach the
    // caller.
    var contexts = [], routes = [], routeFns = []; // routes[i]: Jellyfin's elements contexts[i] routes

    function onAudioRoute(fn) {
        routeFns.push(fn);
    }

    // The contexts that route el, or with no element, those routing one that plays.
    function contextsFor(el) {
        return contexts.filter(function (ctx, i) {
            return el ? routes[i].indexOf(el) >= 0 : routes[i].some(elementPlays);
        });
    }

    function hookAudioContext() {
        [window.AudioContext, window.webkitAudioContext].forEach(function (AC) {
            if (!AC || !AC.prototype || AC.prototype.__wcfHooked || typeof AC.prototype.createMediaElementSource !== 'function') {
                return;
            }
            AC.prototype.__wcfHooked = true;
            afterMethod(AC.prototype, 'createMediaElementSource', null, function (context, args) {
                var el = args[0];
                if (!jellyfinMedia(el)) {
                    return; // another plugin's element: its context isn't Jellyfin's
                }
                var i = contexts.indexOf(context), first = i < 0;
                if (first) {
                    i = contexts.push(context) - 1;
                    routes[i] = [];
                }
                if (routes[i].indexOf(el) < 0) {
                    routes[i].push(el);
                }
                callEach(routeFns, [context, el, first], 'an audio route');
            });
        });
    }

    // ################################################################## fixes for Android

    // ================================================================== fix: stale-player: jellyfin-web #8900
    //
    // Android app: starting a video while audio plays makes playbackManager stop the audio player with its "stopped"
    // event unbound, so the audio player stays _currentPlayer with nothing loaded (the video runs in the app's own
    // player, which never becomes current). The next play throws in onPlaybackChanging
    // (currentItem(activePlayer).ServerId on null), playInternal's catch-all swallows it, and nothing resets the
    // state: no audio or video plays until the app restarts. One of Jellyfin's own local players that is current with
    // nothing loaded is that leftover. It forms in one place: onPlaybackChanging (whichever way the play came:
    // playbackManager.play, nextTrack, the queue) stops the player for the new item, clears the stream it held, and
    // announces the stop naming that item. Switched on, the fix lets it go right there, at a stop that leaves one of these
    // players current with nothing loaded for an item of a media type it doesn't play (canPlayMediaType: the audio
    // player, for a video), and counts it once that change is over (landed, or another play begun) with no player
    // current and no stop of that player's since. Where the new item's player becomes current as it plays (the app set to
    // Jellyfin's web player), the let go only came a moment early, and isn't counted; a change to an item the same player
    // plays never qualifies. Where playbackManager gives up on the new item (cancelPlayback: the server refused it, say),
    // Jellyfin would have let go by itself, and found none current: the player change it would have announced
    // (playerchange, which the media session and the now-playing bar follow) is announced, and nothing counted. A leftover formed some other way (a video player's, for a video the app's player takes), or
    // before the fix found playbackManager, is cleared before every play, and once it has sat idle 3 s, looked at when
    // playbackManager announces a stop and when the app comes back to the front: no timer runs between. Another plugin's
    // player left current with nothing loaded is left for that plugin to let go, by the fix's choice (the rules would
    // allow dropping one in some cases): neither cleared nor judged.
    // Every change of item looks the same for a moment: playbackManager stops the old item (onPlaybackChanging sets its
    // streamInfo to null and announces the stop) and sets the new one only once the server has answered (getItem,
    // PlaybackInfo), so while a play is under way the looks judge and clear nothing: from playbackManager.play until the
    // promise it returns settles (it settles once the new item is set, or the play failed), and from a stop that names a
    // next item (nextTrack and the queue go round play()) until playbackManager announces playbackstart,
    // playbackcancelled or playbackerror; 15 s at most either way. The bug's own play (a video handed to the app's
    // player) settles with the leftover in place, so it is looked at then.
    // Checking: a video started while audio played in Jellyfin's own player is the situation behind the bug. Six seconds
    // on (or once that play has settled), the audio player having let go (it isn't current any more) is a clean pass;
    // still current with nothing loaded is the bug. Watching (off): only that leftover is cleared, once seen, which is
    // all this fix ever does; it just gets reported as well. Neither lets go at the stop: that would hide whether
    // Jellyfin lets go by itself.
    var PLAY_SETTLES = 15000; // a play under way longer than this no longer holds the judgement back
    var staleSince = 0, staleRepairs = 0, staleCheck = null;
    var staleLetGo = null; // switched on: the player let go at onPlaybackChanging's stop, until that change is over
    var playsUnderWay = [], changeUnderWay = 0; // the start of each play() not settled yet; of a change of item announced

    // Whether a play is under way (see above), forgetting those past PLAY_SETTLES.
    function playUnderWay() {
        var now = Date.now();
        playsUnderWay = playsUnderWay.filter(function (at) { return now - at < PLAY_SETTLES; });
        if (changeUnderWay && now - changeUnderWay >= PLAY_SETTLES) {
            changeUnderWay = 0;
        }
        return playsUnderWay.length > 0 || changeUnderWay > 0;
    }

    // A play under way has landed (or given up): what it left is looked at now.
    function playLanded() {
        if (lookTimer) {
            clearTimeout(lookTimer);
            lookTimer = null;
        }
        lookForLeftover();
        checkStaleOutcome();
        countStaleLetGo();
    }

    function isStale(pm) {
        try {
            var cur = pm && pm._currentPlayer;
            return !!(jellyfinPlayer(cur) && !pm.currentItem(cur));
        } catch (e) {
            return false;
        }
    }

    function playerLabel(player) {
        return player.name || player.id || 'player';
    }

    function clearLeftover(pm, why) {
        if (!isStale(pm)) {
            return false;
        }
        var what = why + ' (' + playerLabel(pm._currentPlayer) + ')';
        evidence('stale-player', 'bug', what);
        pm._currentPlayer = null;
        staleRepairs++;
        applied('stale-player', what);
        return true;
    }

    // playbackManager's playbackstop naming a next item (onPlaybackChanging's, the one that leaves the leftover): the
    // player it names, current with nothing loaded, let go if it doesn't play that item's media type.
    function stoppedForAnother(pm, info) {
        var player = info.player;
        try {
            if (!info.nextMediaType || pm._currentPlayer !== player || !isStale(pm) || player.canPlayMediaType(info.nextMediaType)) {
                return;
            }
        } catch (e) {
            return; // nothing to tell by: left to the looks
        }
        pm._currentPlayer = null;
        staleLetGo = player;
    }

    // playbackManager gave up on the new item (cancelPlayback) after a let go at the stop: the change announced as
    // removeCurrentPlayer would have (see above), not counted. The let go left playbackManager holding that player's
    // target (currentTargetInfo), for which it stays silent when the player becomes current again (triggerPlayerChange,
    // playbackmanager.js v12.4 lines 67-77): with this change announced and that one not, the next song would play with
    // no now-playing bar and no notification. setActivePlayer('localplayer') with no player current clears the target
    // and announces nothing (lines 805-812).
    function cancelledAfterLetGo(pm) {
        var player = staleLetGo;
        if (!player || pm._currentPlayer) {
            return;
        }
        staleLetGo = null;
        try {
            pm.setActivePlayer('localplayer');
            window.Events.trigger(pm, 'playerchange', [null, null, player]);
        } catch (e) { /* announced as far as it got */ }
    }

    // Counts the let go at the stop (see above) once its change is over: landed (no play under way), or (over) another
    // play begun.
    function countStaleLetGo(over) {
        var player = staleLetGo;
        if (!player || (!over && playUnderWay())) {
            return;
        }
        staleLetGo = null;
        if (!foundPm._currentPlayer) {
            applied('stale-player', 'stopped for another player (' + playerLabel(player) + ')');
        }
    }

    function audioPlaying(pm) {
        try {
            var cur = pm._currentPlayer, item = jellyfinPlayer(cur) && pm.currentItem(cur);
            return item && item.MediaType === 'Audio' ? cur : null;
        } catch (e) {
            return null;
        }
    }

    function noteInterruption(pm, options) {
        var player = audioPlaying(pm);
        if (!player) {
            return;
        }
        var first = options && options.items && options.items[0];
        staleCheck = { pm: pm, player: player, at: Date.now(), repairs: staleRepairs, video: !!(first && first.MediaType === 'Video') };
        setTimeout(checkStaleOutcome, 6100);
    }

    function checkStaleOutcome() {
        var c = staleCheck;
        if (!c || Date.now() - c.at < 6000 || playUnderWay()) {
            return; // too early, or a play still under way: looked at again once it has landed
        }
        staleCheck = null;
        if (staleRepairs !== c.repairs) {
            return; // the leftover was seen (and reported)
        }
        if (c.pm._currentPlayer === c.player && isStale(c.pm)) {
            clearLeftover(c.pm, 'after a video');
        } else if (c.video && (!c.pm._currentPlayer || c.pm._currentPlayer === window.ExoPlayer)) {
            // Let go with nothing local current: the app's own player took the video, as in the bug's situation. The web
            // or an external player becoming current (the app's other video player choices) tells nothing either way.
            evidence('stale-player', 'clean', 'the audio player let go when a video started');
        }
    }

    // One look once a play under way can no longer hold the judgement back (if nothing else looked before).
    function capPlay() {
        setTimeout(function () {
            if (!playUnderWay()) {
                playLanded();
            }
        }, PLAY_SETTLES + 100);
    }

    function hookStalePlayer(pm) {
        chainMethod(pm, 'play', function (play) {
            return function (options) {
                if (checking('stale-player')) {
                    noteInterruption(pm, options);
                }
                countStaleLetGo(true);
                if (!playUnderWay()) {
                    clearLeftover(pm, 'before play'); // during another play, its change of item is what looks like one
                }
                var at = Date.now(), self = this, args = arguments;
                playsUnderWay.push(at);
                var settled = function () {
                    var i = playsUnderWay.indexOf(at);
                    if (i < 0) {
                        return; // forgotten already (past PLAY_SETTLES): looked at then
                    }
                    playsUnderWay.splice(i, 1);
                    if (changeUnderWay >= at) {
                        changeUnderWay = 0; // the change of item this play announced: it has landed with it
                    }
                    playLanded();
                };
                capPlay();
                return afterSettling(function () {
                    return play.apply(self, args);
                }, settled);
            };
        });
        // The leftover forms when playbackManager stops the audio player for the video (onPlaybackChanging, after its
        // asynchronous bitrate detection), and it announces that stop: let go then (switched on), or look. Played by id,
        // the item wasn't at hand in play(): the stop also says what plays next. A stop that names a next item starts a
        // change of item.
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            if (staleCheck && info && info.player === staleCheck.player && info.nextMediaType === 'Video') {
                staleCheck.video = true;
            }
            if (info && info.nextItem) {
                changeUnderWay = Date.now();
                capPlay();
                if (fixing('stale-player')) {
                    stoppedForAnother(pm, info);
                }
            } else if (info && info.player === staleLetGo) {
                staleLetGo = null; // Jellyfin stopped it (a Stop meanwhile, say), which lets go by itself: not counted
            }
            lookForLeftover();
        });
        // The new item started, or playbackManager gave up on it (cancelPlayback, onPlaybackError).
        ['playbackstart', 'playbackcancelled', 'playbackerror'].forEach(function (type) {
            onPlaybackEvent(pm, type, function () {
                if (type === 'playbackcancelled') {
                    cancelledAfterLetGo(pm);
                }
                if (changeUnderWay) {
                    changeUnderWay = 0;
                    playLanded();
                }
            });
        });
        lookForLeftover(); // one already there
    }

    // A leftover is cleared once it has sat 3 s with no media loaded and no play under way: seen now, then looked at
    // again 3 s on (a few timers per look, none in between; a play landing looks again).
    var lookTimer = null;

    function lookForLeftover() {
        if (!lookTimer) {
            lookTimer = setTimeout(idleLook, 500);
        }
    }

    function idleLook() {
        lookTimer = null;
        var pm = foundPm;
        if (!pm || anyMedia(hasSource) || !isStale(pm) || playUnderWay()) {
            staleSince = 0;
            return;
        }
        var now = Date.now();
        staleSince = staleSince || now;
        var left = 3000 - (now - staleSince);
        if (left > 0) {
            lookTimer = setTimeout(idleLook, left);
            return;
        }
        staleSince = 0;
        clearLeftover(pm, 'idle');
    }

    FIXES['stale-player'] = function () {
        // The Android app only: browsers don't have this bug (their video player becomes current and is removed normally).
        if (androidApp()) {
            withPlaybackManager(hookStalePlayer);
            onVisible(lookForLeftover); // back from the app's own video player
        }
    };

    // ================================================================== fix: wake-audio: not reported
    //
    // With audio normalization on (Jellyfin's default) the audio element plays through a Web Audio context that
    // jellyfin-web creates once and never resumes. Android suspends it when something else takes the audio (the app's
    // own video player, a call, another app); from then on audio loads but stays silent and frozen. Contexts that
    // route one of Jellyfin's media elements are woken whenever one of those plays, and on the next tap if Android
    // insists on one. Only Jellyfin's own: another plugin's player, its element and a context it routes that through,
    // are its own to wake, and its element playing wakes nothing here.
    // Checking and watching: media starting while a context that routes it sleeps gets 1.5 s for Jellyfin (or the
    // browser) to wake it. Awake by then is a clean pass (counted on Android only, where the bug is); still asleep is the
    // bug, and it's woken. Only the element that started counts: a video (jellyfin-web routes only its audio player
    // through Web Audio) says nothing about the audio player's sleeping context.
    var waitingForTap = false, lastWake = 0, wakes = 0, considering = null;

    function asleep(ctx) {
        return ctx.state !== 'running' && ctx.state !== 'closed';
    }

    function wake(reason) {
        if (!repairing('wake-audio')) {
            return;
        }
        var any = false;
        contexts.forEach(function (ctx) {
            if (!asleep(ctx) || !ctx.resume) {
                return;
            }
            any = true;
            var was = ctx.state, p;
            try {
                p = ctx.resume();
            } catch (e) {
                p = Promise.reject(e);
            }
            Promise.resolve(p).then(function () {
                if (ctx.state === 'running') {
                    applied('wake-audio', reason + ' (was ' + was + ')');
                } else {
                    waitForTap();
                }
            }, function () {
                waitForTap();
            });
        });
        if (any) {
            wakes++;
        }
    }

    // el: the element that started (none: whichever routed element plays).
    function considerWake(reason, el) {
        if (considering || !contextsFor(el).some(asleep)) {
            return;
        }
        var c = considering = { wakes: wakes };
        setTimeout(function () {
            considering = null;
            var routing = contextsFor(el);
            if (el ? !elementPlays(el) : !routing.length) {
                return; // paused or stopped meanwhile: nothing to tell
            }
            if (!routing.some(asleep)) {
                if (c.wakes === wakes && /Android/i.test(navigator.userAgent || '')) {
                    evidence('wake-audio', 'clean', 'the audio output woke by itself (' + reason + ')');
                }
                return;
            }
            evidence('wake-audio', 'bug', 'the audio output was still ' + W.contextStates() + ' 1.5 s after ' + reason);
            wake(reason);
        }, 1500);
    }

    // Media starts or comes back: woken at once when on; given its chance first while checking or watching.
    function mediaWakes(reason, el) {
        if (fixing('wake-audio')) {
            wake(reason);
        } else {
            considerWake(reason, el);
        }
    }

    function waitForTap() {
        if (waitingForTap) {
            return;
        }
        waitingForTap = true;
        var once = function () {
            waitingForTap = false;
            document.removeEventListener('pointerdown', once, true);
            document.removeEventListener('keydown', once, true);
            wake('tap');
        };
        document.addEventListener('pointerdown', once, true);
        document.addEventListener('keydown', once, true);
    }

    // A context went to sleep while an element it routes plays: woken (or, checking, given its chance), at most every
    // 3 s, so a context the system keeps taking can't make a loop of it; within those 3 s, once they're up.
    var sleepTimer = null;

    function fellAsleep(ctx) {
        if (!asleep(ctx) || sleepTimer) {
            return;
        }
        var wait = lastWake + 3000 - Date.now();
        if (wait > 0) {
            sleepTimer = setTimeout(function () {
                sleepTimer = null;
                fellAsleep(ctx);
            }, wait);
            return;
        }
        var el = routes[contexts.indexOf(ctx)].filter(elementPlays)[0];
        if (el) {
            lastWake = Date.now();
            mediaWakes('asleep while playing', el);
        }
    }

    // For checking a device: the state of each context that routes Jellyfin's audio.
    W.contextStates = function () {
        return contexts.map(function (c) { return c.state; }).join(',') || 'none';
    };

    FIXES['wake-audio'] = function () {
        onAudioRoute(function (ctx, el, first) {
            if (first && typeof ctx.addEventListener === 'function') {
                // Android suspending it says so: no need to look every second.
                ctx.addEventListener('statechange', function () { fellAsleep(ctx); });
            }
        });
        hookAudioContext(); // before jellyfin-web creates its context
        // Media "play" events don't bubble; listening in the capture phase sees every audio and video element's.
        document.addEventListener('play', function (e) {
            if (jellyfinMedia(e.target)) {
                mediaWakes('play', e.target);
            }
        }, true);
        onVisible(function () {
            if (anyMedia(function (el) { return jellyfinMedia(el) && elementPlays(el); })) {
                mediaWakes('back in front');
            }
        });
    };

    // ================================================================== fix: audio-route: not reported
    //
    // Android app: music and audiobooks answer Jellyfin's own controls (the now-playing bar's pause, seek, stop and play)
    // about half a second late, on the speaker and on Bluetooth; videos, which play in the app's own player, and audio
    // in browsers on a computer answer at once. jellyfin-web's audio player (htmlAudioPlayer setCurrentSrc) routes its
    // <audio> element through a Web Audio context and a gain node (addGainElement) only with audio normalization on
    // (TrackGain or AlbumGain, the default; never on iOS), and then it answers at once; with normalization off the
    // element plays as it is. Chromium on Android seems to play a plain media element through a power-saving output
    // with deep buffers, and Web Audio through its low-latency one. Not reported to Jellyfin.
    // Here, once jellyfin-web's audio player plays with normalization off and nothing routes its element, the element is
    // routed as addGainElement routes it, with a gain of 1, and that gain node handed to the player as its own
    // (gainNode, normalizationGain 1): normalization turned on later then sets the node, where routing the element again
    // would fail (an element is routed once, for good) and leave a new context behind on every track. Only while
    // wake-audio is on the page (on, checked or watched): Android suspends such a context whenever something else takes
    // the audio, and Jellyfin never wakes it. The element is routed once its context runs (one made without a tap may
    // start suspended, and the element would play silence into it; the app's web view lets Web Audio start without
    // one), and only an element that asks for CORS (Web Audio gets silence from another site's media fetched without
    // it, and the element stays routed for whatever it plays next). The context keeps the low-latency output open until
    // the app closes, as normalization's does: some battery. Only jellyfin-web's audio player and its element: another
    // plugin's player plays in an element of its own, routed through Web Audio or not as that plugin decides, and is left
    // alone.
    // Checking and watching: jellyfin-web's audio player playing with normalization off is the situation behind the bug.
    // A graph jellyfin-web built itself while normalization was off is a clean pass; none at all is the bug. The delay
    // itself can't be seen from the page, only its cause.
    var NORMALIZATION_KEY = '-selectAudioNormalization'; // the end of userSettings' '<user id>-selectAudioNormalization'
    var audioRoute = null; // { el, ctx }: the element routed here, or waiting for its context to run (once a page)

    // Audio normalization off, as jellyfin-web reads it (userSettings.selectAudioNormalization, TrackGain when unset);
    // false where it can't be read.
    function normalizationOff() {
        var value = userSetting(NORMALIZATION_KEY);
        return !!value && value !== 'TrackGain' && value !== 'AlbumGain';
    }

    // jellyfin-web's audio player (htmlAudioPlayer), if el is its element.
    function audioPlayerOf(pm, el) {
        var players = (typeof pm.getPlayers === 'function' && pm.getPlayers()) || [];
        return players.filter(function (p) {
            return p && p.id === 'htmlaudioplayer' && p._mediaElement === el;
        })[0] || null;
    }

    // Media the page may read, now and in everything the element plays next (routed once, it stays routed): an element
    // that asks for CORS (crossOrigin), which jellyfin-web sets for all but remote media sources and never takes off, so
    // whatever it loads later is fetched with CORS too. One without it (only remote sources so far, perhaps from the
    // page's own address or through hls.js) could next play another site's media without CORS, silent through Web Audio.
    function readableMedia(el) {
        return !!el.crossOrigin;
    }

    // Jellyfin's element routed while normalization is off by anything but this fix (jellyfin-web, if it routes it
    // anyway, or something else) is marked, for the clean pass: a graph jellyfin-web built while normalization was on
    // stays once it is turned off, and tells nothing. Only Jellyfin's elements come here (the shared hook leaves another
    // plugin's own out), and only the audio player's mark is read.
    function noteRoute(ctx, el) {
        if (!(audioRoute && audioRoute.ctx === ctx) && normalizationOff()) {
            el.__wcfRoutedOff = true;
        }
    }

    function closeContext(ctx) {
        if (typeof ctx.close === 'function') {
            ignoreFailure(ctx.close());
        }
    }

    // fn() once ctx runs: at once if it does; else once resume() settles, which it does when the context may start (at
    // the next tap or key press, where the browser wants one: Chrome before any tap on the page). Not if it is closed.
    function whenRunning(ctx, fn) {
        var done = false;
        var stop = function () {
            done = true;
            document.removeEventListener('click', resume, true);
            document.removeEventListener('keydown', resume, true);
        };
        var settle = function () {
            if (!done && ctx.state === 'running') {
                stop();
                fn();
            }
        };
        var resume = function () {
            if (ctx.state === 'closed') {
                stop();
                return;
            }
            try {
                ignoreFailure(Promise.resolve(ctx.resume()).then(settle));
            } catch (e) { /* the next tap tries again */ }
        };
        if (ctx.state === 'running') {
            settle();
            return;
        }
        document.addEventListener('click', resume, true);
        document.addEventListener('keydown', resume, true);
        resume();
    }

    function routeAudio(player, el) {
        var AC = window.AudioContext || window.webkitAudioContext, ctx;
        try {
            ctx = new AC();
        } catch (e) {
            say('audio-route: no Web Audio context: ' + message(e));
            return;
        }
        var route = audioRoute = { el: el, ctx: ctx };
        whenRunning(ctx, function () {
            if (player.gainNode || contextsFor(el).length) {
                // jellyfin-web (normalization turned on), or something else, routed it meanwhile
                closeContext(ctx);
                if (audioRoute === route) {
                    audioRoute = null;
                }
                return;
            }
            var source;
            try {
                source = ctx.createMediaElementSource(el); // hooked: wake-audio wakes ctx from now on
            } catch (e) {
                say('audio-route: could not route the audio player: ' + message(e));
                closeContext(ctx); // and not tried again on this page
                return;
            }
            var gain = ctx.createGain();
            source.connect(gain);
            gain.connect(ctx.destination);
            player.gainNode = gain;
            player.normalizationGain = 1;
            applied('audio-route', 'routed the audio player through Web Audio (normalization off)');
        });
    }

    // jellyfin-web's audio player started playing (its "playing", also after a pause or a wait for data).
    function judgeAudioRoute(pm, el) {
        if (audioRoute && audioRoute.el === el) {
            return; // routed here, or waiting for its context to run
        }
        var player = audioPlayerOf(pm, el);
        if (!player || !normalizationOff()) {
            return; // with normalization on, jellyfin-web routes it itself
        }
        if (player.gainNode) {
            if (el.__wcfRoutedOff) {
                evidence('audio-route', 'clean', 'jellyfin-web played its audio through Web Audio with normalization off');
            }
            return;
        }
        if (contextsFor(el).length) {
            return; // routed by something else already: left as it is
        }
        if (bug('audio-route', 'the audio player played without Web Audio (normalization off)') && readableMedia(el) && (repairing('wake-audio') || watching('wake-audio'))) {
            routeAudio(player, el);
        }
    }

    FIXES['audio-route'] = function () {
        // The Android app only, where the delay was seen. Chrome on Android plays media the same way and may have it
        // too, but it hasn't been checked there.
        if (!androidApp()) {
            return;
        }
        onAudioRoute(noteRoute);
        hookAudioContext(); // before jellyfin-web creates its context
        withPlaybackManager(function (pm) {
            // Media "playing" events don't bubble: heard in the capture phase.
            document.addEventListener('playing', function (e) { judgeAudioRoute(pm, e.target); }, true);
        });
    };

    // ================================================================== fix: bitrate-cap: jellyfin-web #8554
    //
    // Android (Chrome, and the app, which runs the same web client): with quality on Auto away from home, playback is
    // capped far too low. jellyfin-web caps the measured bitrate by the connection's downlinkMax, which browsers give in
    // megabits per second, but divides it by 8 first (getMaxBandwidth in bitrateTest.ts and ServerConnections.js): a
    // byte rate used as a bit rate, so the cap is 8 times too low (5G reporting 100 Mbps: 8.75 Mbps; 2 Mbps: 0.175).
    // Only Android Chrome and WebView report downlinkMax, and at home Jellyfin lifts the result to at least 140 Mbps, so
    // it shows away from home. The app's own video player reads the same saved result. Jellyfin reads downlinkMax
    // nowhere else, so here it reads 8 times larger, and the cap comes out as Jellyfin's maintainers say it should:
    // 70% of the link's top speed.
    // Jellyfin saves each detection away from home as maxbitrate-<Video|Audio>-false, which shows what its cap did.
    // Checking: with the larger speed, a result exactly at the cap Jellyfin's formula gives means it still divides by 8
    // (the bug); above it means it no longer does (a clean pass: Jellyfin fixed it). Below, the cap didn't matter, and
    // nothing is told. Watching (off): a result exactly at the 8-times-too-low cap is the bug, and the fix is back on
    // from the next detection on (Jellyfin keeps a detection for up to an hour).
    var BITRATE_KEY = /^maxbitrate-(Video|Audio)-false$/;
    var ANY_BITRATE_KEY = /^maxbitrate-(Video|Audio)-(true|false)$/;
    var linkRead = null; // the last downlinkMax read and not yet settled by a save: { mbps, at }

    // Jellyfin's own arithmetic, step by step, so the numbers match its to the last bit.
    function jellyfinCap(mbps) {
        var max = mbps;
        max /= 8;
        max *= 1000000;
        max *= 0.7;
        return max;
    }

    // Whether downlinkMax is reported here: where it isn't (desktop browsers), Jellyfin sets no cap, nothing to fix.
    function hookDownlinkMax() {
        var NI = window.NetworkInformation;
        return wrapGetter(NI && NI.prototype, 'downlinkMax', function (self, v) {
            if (typeof v === 'number' && v > 0 && v < Infinity) {
                linkRead = { mbps: v, at: Date.now() };
                if (repairing('bitrate-cap')) {
                    return v * 8;
                }
            }
            return v;
        });
    }

    // A detection away from home was saved: what did the cap do? Each detection once (a cached one saved again isn't).
    function bitrateSaved(key, value) {
        if (typeof key !== 'string' || !ANY_BITRATE_KEY.test(key)) {
            return;
        }
        // Any saved quality settles the read before it (one at home, or a sign-in's detection that is never saved would
        // otherwise be taken for the next save away from home): only a read seconds old belongs to this save.
        var read = linkRead && Date.now() - linkRead.at < 5000 ? linkRead : null;
        linkRead = null;
        var m = BITRATE_KEY.exec(key);
        var saved = m && read ? parseFloat(value) : NaN;
        if (!(saved > 0)) {
            return;
        }
        var link = read.mbps, buggy = jellyfinCap(link), meant = jellyfinCap(link * 8);
        var what = 'Auto ' + m[1].toLowerCase() + ' quality on a ' + link + ' Mbps link';
        if (repairing('bitrate-cap')) {
            if (saved > meant + 2) {
                evidence('bitrate-cap', 'clean', what + ': ' + megabits(saved) + ' Mbps, past the cap Jellyfin\'s division by 8 gives');
                return;
            }
            if (Math.abs(saved - meant) <= 2) {
                evidence('bitrate-cap', 'bug', what + ': at the cap Jellyfin\'s division by 8 gives');
            }
            if (saved > buggy + 2) {
                applied('bitrate-cap', what + ': ' + megabits(saved) + ' Mbps, where Jellyfin\'s cap stops at ' + megabits(buggy));
            }
        } else if (watching('bitrate-cap') && Math.abs(saved - buggy) <= 2) {
            evidence('bitrate-cap', 'bug', what + ': capped at ' + megabits(buggy) + ' Mbps');
        }
    }

    function hookBitrateSaves() {
        afterMethod(window.Storage && window.Storage.prototype, 'setItem', '__wcfBitrate', function (storage, args) {
            if (storage === window.localStorage) {
                bitrateSaved(args[0], args[1]);
            }
        }, 'Storage.setItem');
    }

    FIXES['bitrate-cap'] = function () {
        // Before jellyfin-web's first bitrate detection. Saves are looked at only where downlinkMax is reported (Android
        // Chrome and WebView): elsewhere no read ever comes before one.
        if (hookDownlinkMax()) {
            hookBitrateSaves();
        }
    };

    // ================================================================== fix: home-refresh: jellyfin-android #822
    //
    // Android app, with its own video player (the default "integrated" ExoPlayer): after watching, the home screen's
    // Continue Watching and Next Up still show what they showed before, until you change page and come back. Those rows
    // reload when playbackManager announces "playbackstop" for a video (emby-itemscontainer, data-monitor
    // "videoplayback"), but the app's player manages its own playlist and would only produce that by sending
    // "itemstopped", which it never does: it reports to the server, not the page. Here, once you're back from the
    // app's player (the first touch or key press on the page, or the page getting focus back: none of those reach the
    // page while the player covers it), playbackManager's "playbackstop" for that video is sent as Jellyfin would
    // have sent it, so the rows (and the Movies and TV pages) refresh as they do after the web player.
    // Checking: Jellyfin announcing the stop by itself before you're back is a clean pass; not announcing it is the bug
    // (and it is announced, as the fix always does). Watching (off): no announcement is reported, and the fix is back on.
    var nativePlay = null;

    function hookAppPlayer(player) {
        onPlay(player, '__wcfHomeRefresh', function (options, play) {
            var items = options && options.items, item = items && items[(options.startIndex || 0)] || (items && items[0]);
            if (item && item.MediaType === 'Video') {
                startNativeWatch(player, item);
            }
            return play();
        });
    }

    function startNativeWatch(player, item) {
        var pm = player.playbackManager;
        nativePlay = { player: player, item: item, at: Date.now(), heard: false };
        awaitReturn(true);
        if (pm && !pm.__wcfHomeHeard) {
            pm.__wcfHomeHeard = true;
            onPlaybackEvent(pm, 'playbackstop', function (e, info) {
                var w = nativePlay;
                if (w && info && info.state && info.state.NowPlayingItem && info.state.NowPlayingItem.Id === w.item.Id) {
                    w.heard = true; // Jellyfin announced it (or this fix did)
                }
            });
        }
    }

    // The signs of being back on the page are listened for only while a video is out in the app's player (a listener
    // added again is added once).
    function awaitReturn(listen) {
        var how = listen ? 'addEventListener' : 'removeEventListener';
        document[how]('pointerdown', backFromAppPlayer, true);
        document[how]('keydown', backFromAppPlayer, true);
        document[how]('visibilitychange', backFromAppPlayer);
        window[how]('focus', backFromAppPlayer);
    }

    function backFromAppPlayer() {
        var w = nativePlay;
        if (!w || Date.now() - w.at < 3000 || document.hidden) {
            return; // still starting (the app's player takes over the screen in this time)
        }
        nativePlay = null;
        awaitReturn(false);
        if (w.heard) {
            evidence('home-refresh', 'clean', 'Jellyfin announced the end of a video in the app\'s player by itself');
            return;
        }
        var pm = w.player.playbackManager, ev = window.Events;
        if (!bug('home-refresh', 'the end of a video in the app\'s player went unannounced') || !pm || !ev || typeof ev.trigger !== 'function') {
            return;
        }
        // What playbackManager sends when a player that manages its own playlist stops (onPlaybackStoppedFromSelfManagingPlayer).
        var state = { NowPlayingItem: w.item, PlayState: {}, NextMediaType: null };
        try {
            ev.trigger(pm, 'playbackstop', [{ player: w.player, state: state, nextItem: null, nextMediaType: null }]);
        } catch (e) { /* a listener failed: as with Jellyfin's own announcement */ }
        applied('home-refresh', 'announced the end of "' + String(w.item.Name || w.item.Id || 'a video').slice(0, 60) + '" after the app\'s player, so the home screen refreshes');
    }

    FIXES['home-refresh'] = function () {
        if (androidApp()) {
            whenSet('ExoPlayer', hookAppPlayer); // the app's ExoPlayerPlugin sets window.ExoPlayer as it is made
        }
    };

    // ================================================================== fix: app-fullscreen: jellyfin-android #1133, #1850
    //
    // Android app, with Jellyfin's web player: after a video ends, or after it moves to a Chromecast or another device
    // (Play To), the app stays fullscreen and locked in landscape, sometimes on a black video screen with the controls
    // over it. The video page asks the app for fullscreen (and landscape) as it opens, but asks it back only when you
    // leave the page while a video still plays here (video/index.js onViewHideStopPlayback): its stop handler drops that
    // step before leaving, and a cast keeps the page open with nothing playing here. Here, once the page that asked has
    // been left, or playback has moved to another device, and Jellyfin hasn't given fullscreen back within a second,
    // the app is asked to leave fullscreen (the app then lets the screen turn again). Pressing Back on that page still
    // stops the cast, as Jellyfin does. The page counts as left as it starts to close (onVideoPageClosing: the same
    // viewbeforehide its own onViewHideStopPlayback gives fullscreen back on), whichever way it is left, also out of
    // the document (Back to the dashboard after a video started there with "Play on", say): the page is heard from the
    // moment it asks, ahead of its own handlers (added after it asks) in older web views too. Only the video page's
    // request is this bug's: the page asks as viewManager makes its controller, its view already in the document and
    // not hidden. The book reader asks for fullscreen too where the browser can't give it (BookOsd, in a dialog over
    // another page, no view of viewManager's), and gives it back itself.
    // Checking: Jellyfin giving it back by itself is a clean pass; not doing so is the bug (and it's given back, as the
    // fix always does). Watching (off): staying fullscreen is reported, and the fix is back on.
    var appFullscreen = null; // { video }: while the app is fullscreen, whether the video page asked for it

    // The video page's view as it is made or shown, or null: viewManager keeps up to three views in the document, the
    // ones not shown hidden (class 'hide'), an earlier video page's among them.
    function shownVideoPage() {
        return document.querySelector('#videoOsdPage:not(.hide)');
    }

    function hookAppShell(shell) {
        if (!shell || typeof shell.enableFullscreen !== 'function' || typeof shell.disableFullscreen !== 'function') {
            return;
        }
        shell.__wcfFullscreen = true;
        beforeMethod(shell, 'enableFullscreen', function () {
            var page = shownVideoPage();
            appFullscreen = { video: !!page };
            if (page) {
                hearVideoPage(page); // already, as the page asks (ahead of its handlers in older web views too)
            }
        });
        beforeMethod(shell, 'disableFullscreen', function () {
            appFullscreen = null;
        });
    }

    function videoPageLeft() {
        stillFullscreen('the video page was left');
    }

    function hookPlayerChanges(pm) {
        onPlaybackEvent(pm, 'playerchange', function (e, player) {
            if (player && !player.isLocalPlayer) {
                stillFullscreen('playback moved to ' + String(player.name || 'another device').slice(0, 40));
            }
        });
    }

    // A sign (why) that the app may be left fullscreen: looked at a second later, if the video page asked for it.
    function stillFullscreen(why) {
        var asked = appFullscreen;
        if (!asked || !asked.video || asked.checking) {
            return; // not the video page's, or a check is already on its way (two signs within a second): one is enough
        }
        asked.checking = true;
        setTimeout(function () {
            if (appFullscreen === null) {
                evidence('app-fullscreen', 'clean', 'Jellyfin left fullscreen by itself (' + why + ')');
                return;
            }
            if (appFullscreen !== asked) {
                return; // asked for again meanwhile (another video's page): that says nothing either way
            }
            if (bug('app-fullscreen', 'the app stayed fullscreen after ' + why) && window.NativeShell) {
                window.NativeShell.disableFullscreen();
                applied('app-fullscreen', 'left fullscreen (and the landscape lock): ' + why);
            }
        }, 1000);
    }

    FIXES['app-fullscreen'] = function () {
        // The Android app only: LG's webOS app has a NativeShell with the same two functions, without this bug.
        if (androidApp()) {
            whenSet('NativeShell', hookAppShell); // the app's native shell (nativeshell.js)
            onVideoPageClosing(videoPageLeft);
            withPlaybackManager(hookPlayerChanges);
        }
    };

    // ================================================================== fix: app-links: jellyfin-web #8394
    //
    // Android app: a link to another site that opens in the same window (plugin changelogs and other Markdown text are
    // plain <a href> links) loads inside the app's web view, which shows it with no address bar or back button and
    // never hands it to a browser: the app has to be closed from the recent apps screen. Links that ask for a new window
    // already go to the browser (the app's onCreateWindow), and jellyfin-web's own link buttons route through
    // NativeShell.openUrl. Such a click goes to the phone's browser the same way. Only in the Android app, whose
    // NativeInterface bridge is in place before the page loads. Not checked after upgrades: checking would mean letting
    // a link trap the app.
    function externalLink(e) {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
            return null;
        }
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a || a.hasAttribute('download')) {
            return null;
        }
        var target = (a.getAttribute('target') || '').toLowerCase();
        if (target && target !== '_self' && target !== '_top' && target !== '_parent') {
            return null; // a new window: the app hands it to the browser already
        }
        var url;
        try {
            url = new URL(a.getAttribute('href'), location.href);
        } catch (err) {
            return null;
        }
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== location.origin ? url : null;
    }

    // The Android app's NativeInterface bridge, where it opens URLs in the phone's browser.
    function appBridge() {
        var ni = window.NativeInterface;
        return ni && typeof ni.openUrl === 'function' ? ni : null;
    }

    FIXES['app-links'] = function () {
        if (!appBridge()) {
            return;
        }
        // On window, as the click bubbles: jellyfin-web's own link handlers have had their say by then.
        window.addEventListener('click', function (e) {
            if (!repairing('app-links')) {
                return;
            }
            var url = externalLink(e);
            if (!url) {
                return;
            }
            e.preventDefault();
            var shell = window.NativeShell;
            if (shell && typeof shell.openUrl === 'function') {
                shell.openUrl(url.href, '_blank');
            } else {
                appBridge().openUrl(url.href);
            }
            applied('app-links', url.host);
        });
    };

    // ================================================================== fix: app-autoplay: jellyfin-android #2259
    //
    // Android app, with Jellyfin's web player: a video started without a tap in the seconds before (from SyncPlay, from
    // "Play on" this phone on another device, or a start that takes a while) stays black at 0:00 with no controls, and
    // tapping it does nothing. The app's web view keeps mediaPlaybackRequiresUserGesture at its default, so each audio
    // or video element's first play() needs a tap from the last few seconds. jellyfin-web swallows the refusal
    // (htmlMediaHelper.js playWithPromise: NotAllowedError, "the user can still click the play button on the video
    // element", which has no controls) and waits for the video to start before it opens the player page, which then
    // never happens. Here, once play() on jellyfin-web's video element was refused for want of a tap, the next tap (not
    // on a button or link, which do their own thing) or key press starts it, if it is still paused with something
    // loaded, after Jellyfin's own handlers had that tap; the tap's permission lasts a few seconds. Audio refused the same
    // way is started by a tap too, but there Jellyfin's now-playing bar shows it paused and its own play button works.
    // Checking: an element's first play() made without a recent tap is the situation behind the bug (a later one
    // tells nothing: a played element no longer needs a tap); the web view letting it play is a clean pass, refusing it
    // is the bug. Watching (off): a refusal is reported, and from then on the next tap starts it.
    var tapStarts = null; // the element the next tap starts

    // A tap on a control (a button, link or field), or a key that goes back or types: Jellyfin's to handle.
    function leftToJellyfin(e) {
        if (e.type === 'keydown') {
            return /^(Escape|Backspace|GoBack|BrowserBack)$/.test(e.key || '') || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '');
        }
        return !!(e.target.closest && e.target.closest('button, a[href], input, select, textarea, [role="button"]'));
    }

    function mediaKind(el) {
        return el.tagName === 'VIDEO' ? 'a video' : 'audio';
    }

    function tapToStart(e) {
        var media = tapStarts;
        if (!media) {
            return;
        }
        if (leftToJellyfin(e)) {
            return; // still waiting for a tap
        }
        tapStarts = null;
        document.removeEventListener('click', tapToStart, true);
        document.removeEventListener('keydown', tapToStart, true);
        setTimeout(function () {
            if (!media.isConnected || !media.paused || !hasSource(media)) {
                return; // gone, or started by Jellyfin's own handler for this tap
            }
            var p = media.play();
            if (p && typeof p.then === 'function') {
                // refused again: waiting for the next tap (watchPlay)
                p.then(function () {
                    applied('app-autoplay', 'started ' + mediaKind(media) + ' the app held back until a tap');
                }, noop);
            }
        }, 0);
    }

    function startOnTap(media) {
        if (!tapStarts) {
            document.addEventListener('click', tapToStart, true);
            document.addEventListener('keydown', tapToStart, true);
        }
        tapStarts = media;
    }

    function watchPlay(el, result) {
        if (!result || typeof result.then !== 'function' || !jellyfinMedia(el)) {
            return;
        }
        var ua = navigator.userActivation, untapped = !el.__wcfPlayed && !!ua && ua.isActive === false;
        el.__wcfPlayed = true;
        result.then(function () {
            if (untapped) {
                evidence('app-autoplay', 'clean', 'the app played ' + mediaKind(el) + ' started without a tap');
            }
        }, function (e) {
            if (!e || e.name !== 'NotAllowedError') {
                return;
            }
            if (bug('app-autoplay', 'the app refused to play ' + mediaKind(el) + ' started without a tap') && el.isConnected) {
                startOnTap(el);
            }
        });
    }

    // play() answers with its own promise: Jellyfin's own handling of a refusal is untouched.
    function hookMediaPlay() {
        afterMethod(window.HTMLMediaElement && window.HTMLMediaElement.prototype, 'play', null, function (media, args, result) {
            watchPlay(media, result);
        }, 'HTMLMediaElement.play');
    }

    FIXES['app-autoplay'] = function () {
        // The Android app only: browsers allow a play() once the page has had any tap, and their users press play.
        if (androidApp()) {
            hookMediaPlay();
        }
    };

    // ================================================================== fix: app-bitrate: jellyfin-android #2227
    //
    // Android app, with its own video player (the default): with quality on Auto, videos are often converted down to
    // about 1 Mbps, or look poor, though the connection could carry far more. The app's player is handed a bitrate for
    // each network (ExoPlayerPlugin.js play: appSettings.maxStreamingBitrate(true/false, 'Video')), and uses the one for
    // the network the server says it is on. With Auto, jellyfin-web saves a bitrate only for the network it believes it
    // is on, the one its bitrate detection ran for; for the other, never saved, maxStreamingBitrate falls back to
    // 1,500,000 (appSettings.js), and the app takes that as a hard limit. jellyfin-web believes otherwise when it
    // started at home and the phone has left since (it keeps the server's first answer), or the two reach the server by
    // different addresses. Here, while the app's player is handed its bitrates, a network on Auto with nothing saved
    // gets what the app's player used for Auto before it read the web client's setting (jellyfin-android 2.7.2): no
    // limit of the web client's, which leaves the 120 Mbps of the app's own device profile (DeviceProfileBuilder.kt
    // MAX_STREAMING_BITRATE), under the server's own limits. Not jellyfin-web's detection for the other network: that
    // one measured another link (at home, the Wi-Fi; jellyfin-web keeps it for an hour), and at home it is lifted to at
    // least 140 Mbps, so it says nothing about this one. A bitrate chosen in the settings, or one saved for that
    // network, is left alone, and nothing is saved.
    // Checking: the app's player asking for the bitrate of a network on Auto with nothing saved is the situation; the
    // answer 1,500,000 is the bug, any other is a clean pass (Jellyfin answered something else itself). Watching (off):
    // the 1.5 Mbps answer is reported, and from then on replaced.
    var AUTO_FALLBACK = 1500000; // appSettings.maxStreamingBitrate's answer with nothing saved
    var APP_AUTO = 120000000; // the app's device profile's MaxStreamingBitrate: its own Auto

    // What the app's player gets for one network, Jellyfin's answer in hand.
    function appPlayerBitrate(settings, inNetwork, answer) {
        if (!settings.enableAutomaticBitrateDetection(inNetwork, 'Video') || parseInt(settings.get('maxbitrate-Video-' + inNetwork) || '0', 10) > 0) {
            return answer; // a bitrate chosen in the settings, or one saved for this network
        }
        var what = 'Auto quality ' + (inNetwork ? 'at home' : 'away from home') + ' with nothing saved';
        if (answer !== AUTO_FALLBACK) {
            evidence('app-bitrate', 'clean', what + ': the app\'s player got ' + megabits(answer) + ' Mbps');
            return answer;
        }
        if (!bug('app-bitrate', what + ': the app\'s player got 1.5 Mbps')) {
            return answer;
        }
        applied('app-bitrate', what + ': gave the app\'s player its own Auto (120 Mbps) instead of 1.5 Mbps');
        return APP_AUTO;
    }

    function hookAppBitrate(player) {
        onPlay(player, '__wcfAppBitrate', function (options, play) {
            var settings = player.appSettings;
            if (!settings || typeof settings.maxStreamingBitrate !== 'function' || typeof settings.get !== 'function' || typeof settings.enableAutomaticBitrateDetection !== 'function') {
                return play();
            }
            // play() reads both bitrates and hands them to the app before it returns (nothing in it waits): answered
            // through this for that long only.
            return whileSwapped(settings, 'maxStreamingBitrate', function (max) {
                return function (inNetwork, mediaType, val) {
                    var answer = max.apply(this, arguments);
                    if (val === undefined && mediaType === 'Video' && typeof answer === 'number') {
                        try {
                            return appPlayerBitrate(settings, !!inNetwork, answer);
                        } catch (e) {
                            hookFailed('the app player\'s bitrate', e); // as Jellyfin answered
                        }
                    }
                    return answer;
                };
            }, play);
        });
    }

    FIXES['app-bitrate'] = function () {
        if (androidApp()) {
            whenSet('ExoPlayer', hookAppBitrate); // the app's ExoPlayerPlugin sets window.ExoPlayer as it is made
        }
    };

    // ================================================================== fix: cast-rejoin: jellyfin-android #459
    //
    // Android app with a Chromecast: soon after something starts playing on it, the playing bar goes away and Remote
    // Control closes, so it can't be controlled from the app any more, and a skip right then can start it over. Each
    // time the receiver starts playing (its PLAYING event: also after a pause, or buffering) it reports
    // 'playbackstart', and jellyfin-web's handler for it runs initializeCastPlayer() again (plugin.js
    // initializeChromecast). In the app, chrome.cast is the app's own bridge (assets/native/chrome.cast.js;
    // ChromecastConnection.initialize), which answers initialize() by handing the session it is casting to to the
    // session listener once more, as a new Session object. jellyfin-web takes that for a new connection
    // (sessionListener, onSessionConnected): its 'connect' handler clears lastPlayerData (the position reads NaN until
    // the next progress report, and a seek meanwhile goes out as 0:00) and makes the Chromecast the active player
    // again, and it sends Identify, which the receiver, while playing, answers with 'playbackstop'
    // (CommandHandler.IdentifyHandler: how it hands a new sender the volume). jellyfin-web then hides the playing bar,
    // closes Remote Control, resets the media session and forgets the position. Here, a reconnect to the session
    // already connected (its sessionId, while the cast player is still connected) still runs onSessionConnected, which
    // puts Jellyfin's listeners on the new Session object (the bridge hands everything to the newest one), but its
    // 'connect' event and its Identify are held back: nothing has changed. A seek to an unknown position (NaN) is
    // dropped instead of sent as 0:00. Only in the Android app, where the reconnects are reported.
    // Checking: a reconnect to the session already connected is the situation; Jellyfin announcing it as a connection
    // ('connect') or sending Identify is the bug (held back, as the fix always does), doing neither (onSessionConnected
    // returning, not failing on the way) a clean pass. The receiver starting to play with no reconnect within 10 s is a
    // clean pass too (Jellyfin no longer sets up again). Watching (off): a reconnect runs as Jellyfin's until it is
    // announced as a connection, which is reported, and held back from then on.
    var REJOIN_WAIT = 10000;
    var rejoining = null; // while onSessionConnected runs for a reconnect: { cast, seen, held }
    var rejoinLook = null;

    // A step Jellyfin takes for a reconnect ('connect' or Identify), reported once: whether it is held back.
    function rejoinStep(what) {
        var r = rejoining;
        if (!r.seen) {
            r.seen = true;
            evidence('cast-rejoin', 'bug', 'Jellyfin took the app\'s reconnect to the Chromecast it was casting to for a new connection (' + what + ')');
        }
        if (!repairing('cast-rejoin')) {
            return false;
        }
        r.held.push(what);
        return true;
    }

    // The 'connect' handler on the shared Events.trigger wrapper (onTrigger): a reconnect's is held back.
    function onCastConnect(obj, args, dispatch) {
        if (rejoining && obj === rejoining.cast && rejoinStep('connect')) {
            return undefined;
        }
        return dispatch();
    }

    // Jellyfin's onSessionConnected for a reconnect, with its Identify (and, through onCastConnect, its 'connect') held
    // back once seen. Neither seen by the time it returns is a clean pass; not when it failed before getting to them.
    function rejoinSession(cast, connect, args) {
        clearTimeout(rejoinLook);
        rejoinLook = null;
        var r = rejoining = { cast: cast, seen: false, held: [] }, finished = false;
        try {
            var result = whileSwapped(cast, 'sendMessage', function (send) {
                return function (msg) {
                    if (msg && msg.command === 'Identify' && rejoinStep('Identify')) {
                        return Promise.resolve();
                    }
                    return send.apply(this, arguments);
                };
            }, function () {
                return connect.apply(cast, args);
            });
            finished = true;
            return result;
        } finally {
            rejoining = null;
            if (r.held.length) {
                applied('cast-rejoin', 'kept the casting controls when the app reconnected to the Chromecast it was casting to (held back Jellyfin\'s ' + r.held.join(' and ') + ')');
            } else if (!r.seen && finished) {
                evidence('cast-rejoin', 'clean', 'Jellyfin took the app\'s reconnect to the Chromecast it was casting to as the same connection');
            }
        }
    }

    function hookCastRejoin(player, cast) {
        if (!cast.__wcfRejoin && typeof cast.onSessionConnected === 'function') {
            cast.__wcfRejoin = true;
            var connect = cast.onSessionConnected, lastId = null;
            cast.onSessionConnected = keepMarks(function (session) {
                var id = (session && session.sessionId) || null, again = !!id && id === lastId && this.deviceState === CAST_ACTIVE;
                lastId = id;
                return again ? rejoinSession(this, connect, arguments) : connect.apply(this, arguments);
            }, connect);
            // The receiver started playing, while checking: no reconnect 10 s later, still in the session the cast player
            // was last handed, is a clean pass (one clears this look; a cast stopped and a new one started meanwhile
            // says nothing).
            if (checking('cast-rejoin')) {
                onPlaybackEvent(cast, 'playbackstart', function () {
                    if (!checking('cast-rejoin') || rejoinLook || cast.deviceState !== CAST_ACTIVE) {
                        return;
                    }
                    var startedIn = lastId;
                    rejoinLook = setTimeout(function () {
                        rejoinLook = null;
                        if (cast.deviceState === CAST_ACTIVE && lastId === startedIn) {
                            evidence('cast-rejoin', 'clean', 'the app didn\'t reconnect to the Chromecast when it started playing');
                        }
                    }, REJOIN_WAIT);
                });
            }
        }
        if (!player.__wcfSeek && typeof player.seek === 'function') {
            player.__wcfSeek = true;
            var seek = player.seek;
            // An unknown position goes out as JSON's null, which the receiver seeks to: 0:00.
            player.seek = keepMarks(function (position) {
                if (repairing('cast-rejoin') && isNaN(parseInt(position, 10))) {
                    applied('cast-rejoin', 'dropped a seek to an unknown position, which the Chromecast would take as 0:00');
                    return undefined;
                }
                return seek.apply(this, arguments);
            }, seek);
        }
    }

    FIXES['cast-rejoin'] = function () {
        if (androidApp()) {
            onTrigger('connect', onCastConnect);
            withCastPlayer(hookCastRejoin);
        }
    };

    // ================================================================== fix: app-notification: not reported
    //
    // The Android app: the media notification's progress bar, for audio played in the page, runs at 1x whatever the
    // playback speed (a book at 1.5x drifts behind, and ends past the end), and stays where it was after a seek made in
    // the page. jellyfin-web fills it through NativeShell.updateMediaSession (mediaSessionSubscriber.ts) with the
    // position and length and no speed, and only at its playback events (a start, pause, unpause); the app
    // (RemotePlayerService) moves the bar on at 1x from the last position it was sent, takes a new length only with a new
    // itemId, and seeks from the bar with playbackManager.seekMs(<ms>) (WebappFunctionChannel.seekTo). Here, for
    // jellyfin-web's own local audio: at a speed other than 1x the notification gets the position and length in
    // listening time (divided by the speed) under the item's id with the speed after it ('<id>@1.5'), so its bar keeps up
    // and ends with the item, and a seek from it (seekMs with the time alone) is multiplied back; and after a seek or a
    // speed change in the page (the audio element's seeked and ratechange) the notification gets the position again.
    // Only while playbackManager's current player, the one mediaSessionSubscriber reports, is jellyfin-web's audio player
    // (htmlAudioPlayer), whose element's speed this reads: that element keeps the speed of the music it played last, so
    // what another player sends (another plugin's local player, under the item's id or an id of its own such as
    // '<id>@<speed>' or '<id>#<chapter>@<speed>'; a remote player's) is passed on as it is, and while that shows nothing
    // is sent again here and seeks from the bar are left as they are. Hooked as the app sets NativeShell (nativeshell.js),
    // so this sits behind any other plugin's hook of it. A speed jellyfin-web might send someday (playbackRate) is
    // taken out: the app copies a fixed list of keys (NativeInterface.kt updateMediaSession) and sets 1x itself
    // (MediaExtensions.kt), and an app that read it would apply it to figures already in listening time.
    // Not checked: jellyfin-web sending a speed wouldn't show that the app uses it, and an app that does would show
    // nothing here. It stays on through upgrades until it's switched off, or a plugin release retires it, once both
    // jellyfin-web and the app handle the speed.
    var notifyShown = null; // jellyfin-web's last data for the notification, while the notification shows it
    var notifyRate = 1;     // the speed the notification was last sent at (while it shows jellyfin-web's data)

    // Whether playbackManager's current player is jellyfin-web's own audio player.
    function audioPlayerCurrent() {
        var player = foundPm && foundPm.getCurrentPlayer();
        return jellyfinPlayer(player) && player.id === 'htmlaudioplayer';
    }

    // The speed jellyfin-web's audio player plays at (htmlAudioPlayer's element).
    function audioRate() {
        var a = document.querySelector('audio.mediaPlayerAudio'), r = a && a.playbackRate;
        return typeof r === 'number' && r > 0 && isFinite(r) ? r : 1;
    }

    // jellyfin-web's data for the notification at the speed its audio plays: in listening time, without a speed of its own.
    function atSpeed(info) {
        var r = repairing('app-notification') ? audioRate() : 1;
        if (r !== 1 && (r !== notifyRate || !notifyShown || notifyShown.itemId !== info.itemId)) {
            applied('app-notification', 'sent the notification ' + (info.title || 'the item') + ' at ' + r + 'x');
        }
        notifyRate = r;
        if (r === 1) {
            return info;
        }
        var sent = copyOf(info, { itemId: info.itemId + '@' + r, position: Math.round((info.position || 0) / r), duration: Math.round((info.duration || 0) / r) });
        delete sent.playbackRate;
        return sent;
    }

    // The app's notification (NativeShell), and the position sent to it again after a seek or a speed change in the
    // page, once for the events of one change, after jellyfin-web's own handlers.
    function hookAppNotification(shell) {
        var send = shell && shell.updateMediaSession, queued = false;
        if (typeof send !== 'function') {
            return;
        }
        shell.updateMediaSession = keepMarks(function (info) {
            var ours = !!info && typeof info === 'object' && info.isLocalPlayer && /^[0-9a-f]{32}$/i.test(info.itemId) && audioPlayerCurrent();
            if (!ours) {
                notifyShown = null; // another plugin's player, or a remote one
                return send.apply(shell, arguments);
            }
            var sent = atSpeed(info);
            notifyShown = info;
            return send.call(shell, sent);
        }, send);
        afterMethod(shell, 'hideMediaSession', null, function () {
            notifyShown = null;
        });
        var again = function (e) {
            var a = e.target;
            if (queued || !notifyShown || !foundPm || !jellyfinMedia(a) || a.tagName !== 'AUDIO' || !repairing('app-notification')) {
                return;
            }
            queued = true;
            setTimeout(function () {
                queued = false;
                var info = notifyShown;
                var at = info && audioPlayerCurrent() && readPosition(foundPm, foundPm.getCurrentPlayer());
                if (!at || at.item !== info.itemId) {
                    return;
                }
                notifyShown = copyOf(info, { action: 'timeupdate', position: Math.round(at.ticks / 10000), isPaused: at.paused });
                send.call(shell, atSpeed(notifyShown));
            }, 0);
        };
        document.addEventListener('seeked', again, true);
        document.addEventListener('ratechange', again, true);
    }

    // The notification's seek bar (seekMs with the time alone): from the listening time it was sent in to the item's,
    // while jellyfin-web's audio player is the current player. Another plugin's wrapper of seekMs, made before this one
    // or after it, is called as it was.
    function hookNotificationSeeks(pm) {
        chainMethod(pm, 'seekMs', function (seekMs) {
            return function (ms) {
                if (arguments.length === 1 && typeof ms === 'number' && notifyShown && notifyRate !== 1 && audioPlayerCurrent()) {
                    return seekMs.call(pm, Math.round(ms * notifyRate));
                }
                return seekMs.apply(pm, arguments);
            };
        });
    }

    FIXES['app-notification'] = function () {
        if (!androidApp()) {
            return;
        }
        whenSet('NativeShell', hookAppNotification);
        withPlaybackManager(hookNotificationSeeks);
    };

    // ################################################################## fixes for phones

    // ================================================================== fix: nowplaying-stop: not reported
    //
    // Phone layout: when playback stops while Now Playing is open, its "playbackstop" listener throws
    // (remotecontrol.js updatePlayerState tests `item !== null`, which is true for undefined, then reads item.Type).
    // Events.trigger calls listeners in a plain loop, so the throw also escapes into playbackManager's own stop
    // handling, which fired the event: the stopped player stays current, and the now-playing bar comes back showing
    // the old item with a play button that does nothing. Now Playing's back step after that line is skipped too.
    // Here, listeners of that one event run each on their own; when one failed and none asked to go back, the back
    // step Now Playing meant to take is taken. Every other event goes to Jellyfin's own trigger unchanged, and so does
    // the stop of another plugin's local player (its own event, or playbackManager's naming it): that plugin guards
    // its own, whichever of the two wrapped Events.trigger first. Jellyfin's own players' stops are taken here, remote
    // ones' (a cast's) included.
    // Checking: a player's stop with nothing next while Now Playing is open in the phone layout is the situation behind
    // the bug; every listener getting through it is a clean pass, one failing with a TypeError (item.Type on undefined,
    // whatever the browser words it) is the bug. A listener failing anywhere else is still contained, but says nothing
    // about this bug. Watching (off): Jellyfin's own trigger runs the event as it is, and that failure is reported (and
    // the error goes on as before).

    // Now Playing's failure (remotecontrol.js reading item.Type): a TypeError, in the bug's situation.
    function nowPlayingFailure(e, situation) {
        return situation && !!e && e.name === 'TypeError';
    }

    function nowPlayingOpen() {
        return /^#!?\/(queue|nowplaying)\b/i.test(location.hash || '');
    }

    // Whether a stop is the bug's situation: a player's own stop (playbackManager's carries .player) with nothing next,
    // Now Playing open in the phone layout, and no video playing. remotecontrol.js reads item.Type only when no video
    // plays (playingAudio): a video's stop (a cast's, say) can't throw there, so it says nothing either way.
    // Never throws, and asks playbackManager last: isPlayingVideo() reads streamInfo.mediaType, which throws while
    // playbackManager moves to the next item (its own playbackstop, fired after it cleared streamInfo), and a throw
    // here, inside that promise chain, stopped the next episode (0.15.0.0 and 0.16.0.0).
    function stopSituation(state, list) {
        if (state.player || state.NextMediaType || !list.length || !layoutIs('mobile') || !nowPlayingOpen() ||
            (state.NowPlayingItem && state.NowPlayingItem.MediaType === 'Video')) {
            return false;
        }
        try {
            return !(foundPm && typeof foundPm.isPlayingVideo === 'function' && foundPm.isPlayingVideo());
        } catch (e) {
            return false; // no stream to tell by: not the situation
        }
    }

    // Whether a stop is another plugin's player's: a local player that isn't one of Jellyfin's, named by
    // playbackManager's stop (its .player) or firing its own (obj).
    function otherPlayersStop(obj, state) {
        var player = state.player || obj;
        return !!player && !!player.isLocalPlayer && !jellyfinPlayer(player);
    }

    // The fix closing Now Playing through Jellyfin's router: whether back was asked without a throw (asked, not done:
    // jellyfin-web's back is async, router/appRouter.js:58). Its failure, at once or later, is listed: a step the fix
    // takes.
    function closeNowPlaying(router, back) {
        var failing = function (e) {
            hookFailed('closing Now Playing', e); // still on Now Playing
        };
        try {
            var going = back.call(router);
            if (going && typeof going.then === 'function') {
                going.then(null, failing);
            }
            return true;
        } catch (e) {
            failing(e);
            return false;
        }
    }

    // The playbackstop handler on the shared Events.trigger wrapper (onTrigger); dispatch() is the trigger it found
    // (Jellyfin's own, or another plugin's wrapper of it).
    function onStopEvent(obj, args, dispatch) {
        var type = 'playbackstop';
        var list = obj && obj._callbacks && obj._callbacks[type];
        var state = (args && args[0]) || {};
        if (!Array.isArray(list) || otherPlayersStop(obj, state)) {
            return dispatch(); // another plugin's player: untouched, neither contained nor judged
        }
        var situation = stopSituation(state, list);
        if (watching('nowplaying-stop')) {
            try {
                return dispatch();
            } catch (e) {
                if (nowPlayingFailure(e, situation)) {
                    evidence('nowplaying-stop', 'bug', message(e));
                }
                throw e;
            }
        }
        var eventArgs = [{ type: type }].concat(args || []);
        var router = window.Emby && window.Emby.Page;
        var back = router && typeof router.back === 'function' ? router.back : null;
        var askedBack = false, failed = null;
        var runListeners = function () {
            list.slice(0).forEach(function (fn) {
                try {
                    fn.apply(obj, eventArgs);
                } catch (e) {
                    failed = e;
                    try {
                        console.error('[Web Client Fixes] a playbackstop listener failed (Jellyfin bug, contained):', e);
                    } catch (x) { /* no console */ }
                }
            });
        };
        if (back) {
            whileSwapped(router, 'back', function () {
                return function () {
                    askedBack = true;
                    return back.apply(this, arguments);
                };
            }, runListeners);
        } else {
            runListeners();
        }
        try { // the listeners have run: nothing from here may throw (onTrigger would run them again)
            if (failed) {
                var next = state.NextMediaType || state.nextMediaType; // a player's state, or playbackManager's stop info
                var leave = !askedBack && !next && back && nowPlayingOpen();
                if (nowPlayingFailure(failed, situation)) {
                    evidence('nowplaying-stop', 'bug', message(failed));
                }
                var closed = leave && closeNowPlaying(router, back);
                applied('nowplaying-stop', message(failed) + (closed ? '; asked Jellyfin to close Now Playing' : ''));
            } else if (situation) {
                evidence('nowplaying-stop', 'clean', 'Now Playing got through a stop');
            }
        } catch (e) {
            hookFailed('a playbackstop after its listeners', e); // stay (not onTrigger's 'the event …': run once)
        }
    }

    FIXES['nowplaying-stop'] = function () {
        // jellyfin-web sets window.Events as it starts
        onTrigger('playbackstop', onStopEvent);
        // found, foundPm says whether a video plays
        withPlaybackManager(noop);
    };

    // ================================================================== fix: mouse-cursor: jellyfin-web #8716, jellyfin-android #2231
    //
    // Phone layout with a mouse (the Android app or Chrome on Samsung DeX, a Chromebook or a phone with a mouse, a
    // browser set to the mobile layout): in the video player the mouse pointer disappears once the controls fade out,
    // and never comes back, though moving it still brings the controls back. The video page's hideOsd always calls
    // mouseManager.hideCursor() (body.mouseIdle, and over the player cursor: none), but mouseManager listens for the
    // mouse moving, to show it again, only outside the phone layout (mouseManager.js initMouse: !layoutManager.mobile).
    // Here, in the phone layout, a mouse move as mouseManager counts one (10 px or more) while the pointer is hidden
    // shows it, after Jellyfin's own handlers had the move; and it is hidden again with the controls, as Jellyfin means
    // (mouseManager, which still counts it hidden, won't hide it again by itself). Touch is left alone. The mouse is
    // listened for only from the controls fading out in the phone layout (the one place it hides the pointer there)
    // until the pointer has been looked at.
    // Checking: a mouse move while the pointer is hidden, in the phone layout, is the situation; Jellyfin showing the
    // pointer by itself is a clean pass, leaving it hidden is the bug. Watching (off): the hidden pointer is reported,
    // and from then on shown.
    var cursorAt = null, cursorLook = false, cursorShown = false, cursorListening = false;

    function onCursorMove(e) {
        if (e.pointerType !== 'mouse') {
            return;
        }
        // mouseManager.js onPointerMove: the first move only notes where the mouse is; moves under 10 px don't count.
        var x = e.screenX || e.clientX || 0, y = e.screenY || e.clientY || 0, last = cursorAt;
        if (!last) {
            cursorAt = { x: x, y: y };
            return;
        }
        if (Math.abs(x - last.x) < 10 && Math.abs(y - last.y) < 10) {
            return;
        }
        last.x = x;
        last.y = y;
        if (cursorLook || !document.body || !document.body.classList.contains('mouseIdle')) {
            return;
        }
        cursorLook = true;
        setTimeout(function () { // after Jellyfin's own handlers for the move
            cursorLook = false;
            var body = document.body;
            listenForMouse(false); // looked (or the layout changed meanwhile, which says nothing): until the next fade
            if (!layoutIs('mobile')) {
                return;
            }
            if (!body.classList.contains('mouseIdle')) {
                evidence('mouse-cursor', 'clean', 'Jellyfin showed the mouse pointer again in the phone layout');
                return;
            }
            if (bug('mouse-cursor', 'the mouse pointer stayed hidden after it moved, in the phone layout')) {
                body.classList.remove('mouseIdle');
                body.classList.remove('mouseIdle-tv');
                cursorShown = true;
                applied('mouse-cursor', 'showed the mouse pointer again over the video player');
            }
        }, 0);
    }

    // Captured, so the move is seen with the pointer as it was before any handler of Jellyfin's for it, whichever
    // listened first. Where the mouse was is kept between times, as mouseManager and the video page keep it.
    function listenForMouse(listen) {
        if (listen !== cursorListening) {
            cursorListening = listen;
            if (listen) {
                document.addEventListener('pointermove', onCursorMove, { passive: true, capture: true });
            } else {
                document.removeEventListener('pointermove', onCursorMove, { passive: true, capture: true });
            }
        }
    }

    FIXES['mouse-cursor'] = function () {
        // The controls fading out (hideOsd, just before it hides the pointer): the mouse is listened for, and the pointer
        // is hidden again if this fix showed it.
        onPlaybackEvent(document, 'SHOW_VIDEO_OSD', function (e, shown) {
            if (shown !== false || !layoutIs('mobile') || !document.body) {
                return;
            }
            listenForMouse(true);
            if (cursorShown) {
                cursorShown = false;
                document.body.classList.add('mouseIdle');
            }
        });
    };

    // ================================================================== fix: home-empty: not reported
    //
    // Phones (the Android app, a phone's browser in fullscreen), and any window that crosses 900 px wide just then: back
    // from a video watched in landscape, the home screen stays empty, without an error, when its library list is over a
    // minute old. jellyfin-web 12.x's side menu (ResponsiveDrawer) is a fixed one at 900 px wide and over and a swiped
    // one under, and the menu's library list watches ['User', id, 'Views'] (useUserViews). Back on the home screen
    // with that list stale, the menu fetches it again, and the home screen waits on the same query (homesections.js
    // loadSections: queryClient.fetchQuery; query, on master), which joins that fetch. The phone turns upright as the
    // video page closes, the fixed menu goes, and with it the fetch's last watcher: TanStack Query 5 cancels the fetch
    // (Query.removeObserver: cancel({ revert: true }), the request aborted), and a call that joined it rejects with the
    // CancelledError (one that started the fetch gets the list it had), which loadSections only logs. Here a fetchQuery
    // or query call waiting on a fetch that lost its last watcher meanwhile, and rejected with that CancelledError, is
    // made again (three times at most), which fetches the list anew or joins the new menu's fetch. Any other failure,
    // and a cancellation with the watchers still there (a sign-out removing the query), is left as Jellyfin's.
    // Checking: a call that joined a fetch that was cancelled as its last watcher went is the situation; the call
    // answering is a clean pass, the CancelledError the bug. Watching (off): the CancelledError is reported, and from
    // then on the call is made again.
    var HOME_EMPTY_TRIES = 3;

    // TanStack Query's CancelledError (retryer.ts), as a minified bundle has it: its message, and revert and silent.
    function cancelledFetch(e) {
        return !!e && typeof e === 'object' && e.message === 'CancelledError' && 'revert' in e && !e.silent;
    }

    // Whether a query has a fetch under way.
    function underWay(q) {
        return !!q && !!q.state && q.state.fetchStatus !== 'idle';
    }

    function hookHomeEmpty(client) {
        var cache = client.getQueryCache();
        // A query losing its last watcher is marked (a new mark each time), with whether its fetch was cancelled then and
        // there (TanStack puts the query back as it was, fetchStatus idle, before telling the cache).
        onCacheEvent(client, function (event) {
            var q = event.type === 'observerRemoved' && event.query;
            if (q && typeof q.getObserversCount === 'function' && q.getObserversCount() === 0) {
                q.__wcfCut = { cancelled: !underWay(q) };
            }
        });
        ['fetchQuery', 'query'].forEach(function (name) {
            var original = client[name];
            if (typeof original !== 'function') {
                return;
            }
            client[name] = keepMarks(function (options) {
                var self = this, args = arguments, tries = 0, hash;
                try { // the hash the call files the query under, for looking it up without a scan of the cache
                    hash = options.queryHash || client.defaultQueryOptions(options).queryHash;
                } catch (e) { /* looked up by its key */ }
                var find = function () {
                    try {
                        return cachedQuery(cache, hash, options.queryKey);
                    } catch (e) {
                        return null;
                    }
                };
                var fetchOnce = function () {
                    var joined = underWay(find());
                    var p = original.apply(self, args), q = find();
                    // Answered from the cache (or not a promise): nothing to wait on.
                    if (!underWay(q) || !p || typeof p.then !== 'function') {
                        return p;
                    }
                    var seen = q.__wcfCut, what = keyWords(q.queryKey);
                    var cut = function () { // the query's last watcher went while the call waited
                        return q.__wcfCut !== seen ? q.__wcfCut : null;
                    };
                    return p.then(function (data) {
                        var c = cut();
                        if (joined && c && c.cancelled) {
                            evidence('home-empty', 'clean', 'Jellyfin answered a page waiting on ' + what + ' after its fetch was cancelled as the side menu changed');
                        }
                        return data;
                    }, function (e) {
                        if (!cut() || !cancelledFetch(e) || tries >= HOME_EMPTY_TRIES ||
                            !bug('home-empty', what + ' cancelled under a page waiting on it, as the side menu changed')) {
                            throw e;
                        }
                        tries++;
                        applied('home-empty', 'fetched ' + what + ' again, which the side menu changing had cancelled while the page waited on it');
                        return fetchOnce();
                    });
                };
                return fetchOnce();
            }, original);
        });
    }

    FIXES['home-empty'] = function () {
        withQueryClient(hookHomeEmpty);
    };

    // ################################################################## fixes for TVs

    // ================================================================== fix: pause-key: jellyfin-web #8484
    //
    // LG webOS TVs (webOS 6 at least): the remote's Pause key arrives as keyCode 19 with an empty `code`. jellyfin-web
    // names a key by its keyCode first, then by its code (keyboardNavigation.js getKeyName), and 12.0 dropped
    // 19: 'Pause' from that table: the key has no name and pausing from the remote does nothing (Play, 415, still works).
    // Newer firmware sends code "Pause", which Jellyfin handles. keyCode 19 is the Pause key whatever `code` comes with it
    // (empty, or another name a TV may use), so any code but "Pause" counts. jellyfin-web marks every key it acts on
    // (preventDefault), so a Pause press that went through the page unmarked was ignored: it is passed on again as the
    // key newer firmware sends, the way jellyfin-web's own video player passes keys on. The LG app loads the web
    // client from the server, so it gets this script; Samsung's Tizen app bundles its own copy, which no plugin reaches.
    // Checking: a bare Pause press is the situation behind the bug; Jellyfin marking it handled is a clean pass, leaving
    // it unmarked is the bug. Watching (off): an unmarked press is reported, and the fix is back on from that press on.
    function remotePauseKey(e) {
        return e.keyCode === 19 && e.code !== 'Pause' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    }

    function pauseKeyName(e) {
        return 'keyCode 19, ' + (e.code ? 'code ' + e.code : 'no code');
    }

    function passPauseOn(target, name) {
        var copy;
        try {
            copy = new KeyboardEvent('keydown', { key: 'Pause', code: 'Pause', bubbles: true, cancelable: true, view: window });
        } catch (e) {
            return;
        }
        var to = target && target.isConnected ? target : (document.activeElement || document.body);
        to.dispatchEvent(copy);
        if (copy.defaultPrevented) {
            applied('pause-key', 'the remote\'s Pause key (' + name + ') passed on as Pause');
        }
    }

    function onPauseKey(e) {
        if (!remotePauseKey(e) || e.defaultPrevented) {
            return;
        }
        var target = e.target, name = pauseKeyName(e);
        // After every listener had the press (jellyfin-web's is on window, bubbling).
        setTimeout(function () {
            if (e.defaultPrevented) {
                evidence('pause-key', 'clean', 'Jellyfin handled the remote\'s Pause key');
                return;
            }
            if (bug('pause-key', 'the remote\'s Pause key (' + name + ') went unhandled')) {
                passPauseOn(target, name);
            }
        }, 0);
    }

    FIXES['pause-key'] = function () {
        window.addEventListener('keydown', onPauseKey, true);
    };

    // ================================================================== fix: tv-header: jellyfin-web #8868
    //
    // TVs that load the server's web client (LG's webOS app, Xbox, PlayStation, TV browsers; not Samsung's Tizen app,
    // which bundles its own copy): with the display mode on Auto (the default; LG's app doesn't show the setting),
    // pressing Save in Settings › Display hides the header (logo, Home and Favourites, search, the user button, the
    // menu) from the next page on, until the app restarts. Save calls layoutManager.setLayout('') every time, the field
    // shown or not (displaySettings.js saveUser; useDisplaySettings.ts too). For Auto, setLayout (layoutManager.js) runs
    // autoLayout(), which lays out for the TV with setLayout('tv', false) and announces it ('modechange') with `modern`
    // false, the TV being a legacy layout (LegacyLayoutModes); back in the outer call, `this.modern = !isLegacyLayout`
    // with '' (not in that set) turns it true, and announces again. The legacy app hides its header while `modern` is
    // true (RootAppRouter.tsx: <AppHeader isHidden={layoutManager.modern || ...}>, drawn again at each navigation), and
    // appRouter.js sends book libraries to a page only the modern app has. At start-up init() calls autoLayout()
    // directly, so a restart puts it right.
    // Here, at that second announcement (in Events.trigger, before any listener), with Auto saved: when the one just
    // before it, in the same script step, was the TV's layout with `modern` false, and this one is the same layout with
    // only `modern` turned true, `modern` goes back to false. A Jellyfin that keeps autoLayout's choice never turns it,
    // and a TV layout of the modern app, should one come, would be announced modern by autoLayout itself: neither is
    // touched. Installed where Jellyfin laid the page out for a TV as it started (layoutManager does so as its module
    // loads, before jellyfin-web sets window.Events), or where a layout other than Auto is saved, from which a switch to
    // Auto can bring the TV's.
    // Checking: once the step with the announcements is over (a microtask later), the TV's layout with Auto saved is
    // the situation; `modern` turned true by the outer call is the bug (repaired at once, as always), left false a
    // clean pass. Watching (off): Jellyfin's code runs as it is; the turn is reported at the end of the step, and
    // `modern` put back then, before the next page is drawn.
    // this step's layout announcements: { lm, last (what the latest said), turned }
    var layoutStep = null;

    function isLayoutManager(o) {
        return !!o && typeof o.setLayout === 'function' && typeof o.autoLayout === 'function' && typeof o.getSavedLayout === 'function';
    }

    // The display mode on Auto, as Jellyfin reads it: Save stores '' for it.
    function autoLayoutSaved(lm) {
        try {
            var saved = lm.getSavedLayout();
            return !saved || saved === 'auto';
        } catch (e) {
            return false;
        }
    }

    function tvLayout(lm) {
        return lm.tv === true && layoutIs('tv');
    }

    function keepTvHeader(lm) {
        lm.modern = false;
        applied('tv-header', 'kept the TV layout\'s header after Settings › Display was saved on Auto');
    }

    function layoutFlags(lm) {
        return { tv: lm.tv === true, mobile: lm.mobile === true, desktop: lm.desktop === true, modern: lm.modern === true };
    }

    // A layout other than Auto saved on this device (appSettings keeps it in localStorage as 'layout').
    function layoutChosen() {
        try {
            var saved = window.localStorage.getItem('layout');
            return !!saved && saved !== 'auto';
        } catch (e) {
            return true; // can't tell: hooked
        }
    }

    function onLayoutChange(lm, args, dispatch) {
        if (!isLayoutManager(lm)) {
            return dispatch();
        }
        var step = layoutStep;
        if (!step || step.lm !== lm) {
            step = layoutStep = { lm: lm, last: null, turned: false };
            Promise.resolve().then(function () { endLayoutStep(step); });
        }
        var last = step.last, now = layoutFlags(lm);
        if (last && last.tv && !last.modern && now.modern && now.mobile === last.mobile && now.desktop === last.desktop &&
            tvLayout(lm) && autoLayoutSaved(lm)) {
            step.turned = true;
            if (repairing('tv-header')) {
                keepTvHeader(lm);
            }
        }
        step.last = layoutFlags(lm);
        return dispatch();
    }

    function endLayoutStep(step) {
        if (layoutStep === step) {
            layoutStep = null;
        }
        var lm = step.lm;
        if (!tvLayout(lm) || !autoLayoutSaved(lm)) {
            // not the TV's layout on Auto: the bug can't happen
            return;
        }
        if (step.turned) {
            evidence('tv-header', 'bug', 'Settings › Display saved on Auto: Jellyfin marked the TV layout as the modern one');
            // was watching: put back before the next page is drawn
            if (lm.modern === true && repairing('tv-header')) {
                keepTvHeader(lm);
            }
        } else if (lm.modern === false) {
            evidence('tv-header', 'clean', 'Jellyfin kept the TV layout after Settings › Display was saved on Auto');
        }
    }

    FIXES['tv-header'] = function () {
        whenSet('Events', function () {
            if (layoutIs('tv') || layoutChosen()) {
                onTrigger('modechange', onLayoutChange);
            }
        });
    };

    // ================================================================== fix: tv-guide-scroll: jellyfin-web #5705
    //
    // TV layout (LG's webOS app, TV browsers, any browser set to the TV layout; not Samsung's Tizen app, which bundles
    // its own copy): in Live TV › Guide, moving down through the channels, the guide stops following the focus. With
    // more channels than about twice what fits, the focused channel goes off the bottom of the screen (from the 7th row
    // on a 720p screen) and stays below it, the guide moving late and too little. Since 10.9 (jellyfin-web 7607c8d,
    // "Fix iOS 12 crashing in scroller") the scroller (lib/scroller/index.js ensureSizeInfo) measures its frame as the
    // slider's clientHeight instead of the frame's own height. A horizontal slider is as wide as its frame, but the
    // guide's vertical one is as tall as all its rows (.programContainer is align-items: flex-start), so getPos, which
    // is where that size reaches the scroller's callers (a row's center, end and isVisible), centres a row on a "frame"
    // as tall as the whole guide: the target falls short by half the difference, and slideTo, which in the TV layout
    // only keeps it from going above the top, leaves the guide at the top until the focus is halfway down the list,
    // then that far behind it. guide.js (onScrollerFocus) calls the vertical scroller's toCenter(row, true) at each Up
    // or Down; nothing else scrolls it (scrollManager leaves custom scrollers alone).
    // getPos is each scroller's own property (self.getPos), and the scroller reads it from there at each call:
    // the prototype's to(location, item) behind toStart, toCenter and toEnd as this.getPos, getCenterPosition as
    // self.getPos. Here the guide's vertical scroller, and no other, has its getPos wrapped: jellyfin-web's answer, with
    // center, end and isVisible worked out again on the frame's own height, measured then (the frame size Jellyfin used
    // shows in its answer: end is offset - frameSize + size). Jellyfin's to then runs as it is, slideTo(itemPos.center,
    // immediate, itemPos), so the TV layout's limits, the guide's data-skipfocuswhenvisible and both ways of scrolling
    // (transform, or native as on webOS) stay jellyfin-web's. Where Jellyfin measured the frame right, its own answer
    // goes back untouched. The scroller is hooked as the focus enters the guide in the TV layout, by a focus listener on
    // document, ahead of the guide's own on the scroller; a new one emby-scroller makes (each time the guide is attached)
    // is hooked at the next focus in the guide. The layout is looked at on each call. A right-to-left layout is left to
    // jellyfin-web. Only guide.js's toCenter is judged and counted: the getPos it asks inside the focus event of an Up
    // or Down, about the row being focused (that listener notes the event), always with immediate (slideTo goes where it
    // says), so there a centre that differs from Jellyfin's is a step-in. Any other caller (toStart, toEnd,
    // getCenterPosition, none of them on 12.4's guide) gets the corrected answer, neither judged nor counted.
    // Checking: an Up or Down centring in a guide taller than its frame is the situation, judged on getPos's answer.
    // Jellyfin's target leaving the focused row outside the frame is the bug (repaired, as always); Jellyfin's target
    // equal to the centred one, short of either end of the guide, is a clean pass. Watching (off): jellyfin-web's
    // answer goes back as it is until its target would leave the row outside the frame: that is reported, and the row
    // centred, from that press on.

    // jellyfin-web's getPos answer pos for a row in the guide's scroller s (frame el), against the same on el's own
    // height: null where it can't tell (jellyfin-web's scroller not as expected, no answer, a right-to-left layout).
    function guideCentring(el, s, pos) {
        var slider = typeof s.getScrollSlider === 'function' ? s.getScrollSlider() : null, frame = el.offsetHeight;
        if (!slider || typeof s.getScrollPosition !== 'function' || !pos || !(frame > 0) ||
            ![pos.start, pos.center, pos.end, pos.size].every(isFinite) ||
            document.documentElement.getAttribute('dir') === 'rtl') {
            return null;
        }
        // The frame size Jellyfin centred on, and its frame size before 10.9: the frame's offsetHeight, its padding
        // included (the guide's 15em at the bottom, livetv.scss, is room to scroll the last channels up to the middle,
        // inside the frame).
        var used = pos.start + pos.size - pos.end, centre = pos.center + (used - frame) / 2;
        // Where slideTo lands in the TV layout: never above the top; scrolled natively, the browser stops at the end.
        var native = typeof s.getScrollEventName === 'function' && s.getScrollEventName() === 'scroll';
        var bottom = native ? Math.max(el.scrollHeight - el.clientHeight, 0) : Infinity;
        var theirs = Math.min(Math.max(pos.center, 0), bottom), ours = Math.min(Math.max(centre, 0), bottom);
        var right = Math.abs(used - frame) < 1, at = s.getScrollPosition();
        return {
            frame: frame, theirs: theirs, ours: ours, right: right,
            same: Math.abs(theirs - ours) < 1,
            outside: !right && (pos.start < theirs - 1 || pos.start + pos.size > theirs + frame + 1),
            // a guide taller than its frame, and a row to scroll to short of either end, so that the two agreeing says
            // Jellyfin measured the frame right, not that both stopped at an end
            due: ours >= 1 && ours <= bottom - 1 && Math.max(slider.offsetHeight, slider.scrollHeight) > frame + 1,
            // getPos's answer on the real frame. isVisible: in view from where the scroller is (Jellyfin's own reckoning
            // when it scrolls by transform, the only way its slideTo reads it), so a row the frame shows stays where it
            // is when not asked to move at once, as it would have with Jellyfin's larger frame.
            pos: {
                start: pos.start, center: centre, end: pos.start - frame + pos.size, size: pos.size,
                isVisible: pos.start >= at && pos.start + pos.size <= at + frame
            }
        };
    }

    // The focus event of the guide's latest focus, noted by onGuideFocus ahead of guide.js's own listener.
    var guideFocusEvent = null;

    // Whether getPos is asked about the row being focused while its focus event is dispatched: guide.js's toCenter at an
    // Up or Down. An event's eventPhase goes back to NONE (0) once it has been dispatched, and the note with it.
    function guideCentringAsked(item) {
        var e = guideFocusEvent;
        if (e && !e.eventPhase) {
            e = guideFocusEvent = null;
        }
        return !!(e && item && typeof item.contains === 'function' && item.contains(e.target));
    }

    // The guide's getPos answer for item: corrected where Jellyfin centres on the wrong frame size, else undefined
    // (Jellyfin's own, as it is). Judged and counted only where guide.js's toCenter asks (guideCentringAsked).
    function guidePos(el, s, item, pos) {
        var c = layoutIs('tv') ? guideCentring(el, s, pos) : null;
        if (!c) {
            return undefined;
        }
        var judged = guideCentringAsked(item);
        var row = Math.round(pos.start) + '-' + Math.round(pos.start + pos.size) + ' px';
        if (judged && c.outside) {
            evidence('tv-guide-scroll', 'bug', 'Jellyfin would have left the focused row (' + row + ') outside the guide (' +
                Math.round(c.theirs) + '-' + Math.round(c.theirs + c.frame) + ' px)');
        } else if (judged && c.same && c.due) {
            evidence('tv-guide-scroll', 'clean', 'Jellyfin centred the focused row in the guide');
        }
        // read after the evidence: the bug, seen while watching, brings the fix back on
        if (c.right || !repairing('tv-guide-scroll')) {
            return undefined;
        }
        if (judged && !c.same) {
            applied('tv-guide-scroll', 'centred the focused row (' + row + ') in the guide at ' + Math.round(c.ours) +
                ' px, where Jellyfin would have scrolled to ' + Math.round(c.theirs) + ' px');
        }
        return c.pos;
    }

    // s, not this: jellyfin-web's getPos reads its scroller as self, so it answers whatever this it is asked with.
    function hookGuideScroller(el) {
        var s = el.scroller;
        if (s && typeof s.getPos === 'function' && !s.getPos.__wcfGuide) {
            afterMethod(s, 'getPos', '__wcfGuide', function (self, args, pos) {
                return guidePos(el, s, args[0], pos);
            });
        }
    }

    // Captured on document: before the guide's own focus listener (on the scroller, captured) asks it to centre.
    function onGuideFocus(e) {
        var t = e.target;
        var el = layoutIs('tv') && t && typeof t.closest === 'function' ? t.closest('.guideVerticalScroller') : null;
        if (el) {
            guideFocusEvent = e;
            hookGuideScroller(el);
        }
    }

    FIXES['tv-guide-scroll'] = function () {
        // Any browser can be set to the TV layout, and a layout can change without a reload: looked at on each focus.
        document.addEventListener('focus', onGuideFocus, true);
    };

    // ################################################################## fixes for computers

    // ================================================================== fix: native-subtitles: jellyfin-web #6728, #8621
    //
    // Chrome, Edge, Brave and other Chromium browsers on a computer: in fullscreen, subtitles drawn by the browser's own
    // text track renderer vanish once the player's controls fade out, mostly on 1440p and 4K screens, and come back
    // while the mouse moves (also #5665, #8622). Jellyfin's own subtitle element (subtitle styling "Custom") isn't
    // affected, and "Auto" already picks it for Firefox, Safari and others, but not for Chromium
    // (subtitleStyles.ts useCustomSubtitles). jellyfin-web reads the styling from localStorage
    // (<user id>-localplayersubtitleappearance3) each time it loads a subtitle track, so while a video player is open,
    // "Auto" reads as "Custom" there on desktop Chromium. "Native" or "Custom" chosen in the settings are left alone, and
    // nothing is written back.
    // userSettings.getSubtitleAppearanceSettings merges what it reads into a shared defaults object, so a "Custom" read
    // during playback would stick for the rest of the page and show on the subtitle settings page. Outside the player a
    // missing styling therefore reads as an explicit "Auto", which is what missing means.
    // Checking: once a page, the styling reads as Jellyfin's own "Auto" for one video, to see what Jellyfin picks by
    // itself: the browser's text track (the bug: the fix is still needed, and it's back from the next subtitle track on)
    // or its own subtitle element (fixed: Jellyfin fixed it, and the fix stands down). Only outside fullscreen, and three
    // tries a page at most.
    var SUBTITLE_KEY = 'localplayersubtitleappearance3';
    var USER_SUBTITLE_KEY = '-' + SUBTITLE_KEY; // the end of a user's own: '<user id>-' + SUBTITLE_KEY
    var probe = null, probes = 0, probed = false;

    function desktopChromium() {
        var ua = navigator.userAgent || '';
        return /Chrome\/\d+/.test(ua)
            && !/Android|Mobile|; wv\)|Tizen|Web0S|webOS|SmartTV|SMART-TV|CrKey|PlayStation|Xbox/i.test(ua);
    }

    function browserName() {
        var ua = navigator.userAgent || '';
        var m = /Edg\/(\d+)/.exec(ua) || /OPR\/(\d+)/.exec(ua) || /Chrome\/(\d+)/.exec(ua);
        return m ? ({ Edg: 'Edge', OPR: 'Opera' }[m[0].split('/')[0]] || 'Chrome') + ' ' + m[1] : 'Chromium';
    }

    // Read for every storage read jellyfin-web makes: nothing is made to tell.
    function isSubtitleKey(key) {
        return typeof key === 'string'
            && (key === SUBTITLE_KEY || key.indexOf(USER_SUBTITLE_KEY, key.length - USER_SUBTITLE_KEY.length) !== -1);
    }

    // A read of the styling, on desktop Chromium (the only place the hook is installed).
    function subtitleStylingRead(value) {
        if (!repairing('native-subtitles')) {
            return value; // Jellyfin picks its own subtitle element by itself (a check saw it): as stored
        }
        var settings;
        try {
            settings = JSON.parse(value || '{}');
        } catch (e) {
            return value;
        }
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
            return value;
        }
        if (settings.subtitleStyling && settings.subtitleStyling !== 'Auto') {
            return value; // Native or Custom chosen
        }
        var video = document.querySelector('.videoPlayerContainer video');
        if (video && checking('native-subtitles') && probeFor(video)) {
            settings.subtitleStyling = 'Auto';
            return JSON.stringify(settings);
        }
        settings.subtitleStyling = video ? 'Custom' : 'Auto';
        if (video && !video.__wcfSubtitleStyling) {
            // counted once a video element (marked: nothing here keeps one Jellyfin has removed)
            video.__wcfSubtitleStyling = true;
            applied('native-subtitles', 'subtitle styling Auto: Jellyfin\'s subtitle element (' + browserName() + ')');
        }
        return JSON.stringify(settings);
    }

    function manualTracksShowing(video) {
        var shown = [], tracks = video.textTracks || [];
        for (var i = 0; i < tracks.length; i++) {
            if (String(tracks[i].label || '').indexOf('manualTrack') >= 0 && tracks[i].mode === 'showing') {
                shown.push(tracks[i]);
            }
        }
        return shown;
    }

    // Whether this video is the one Jellyfin's own choice is being seen on (starting that if none was yet). The look
    // polls the page four times a second, for 10 s at most: the one timer of its kind in this script, and only while
    // checking.
    function probeFor(video) {
        if (probe) {
            return probe.video === video;
        }
        if (probed || probes >= 3 || document.fullscreenElement || document.webkitFullscreenElement) {
            return false;
        }
        probes++;
        var p = probe = { video: video, inner: document.querySelector('.videoSubtitlesInner'), shown: manualTracksShowing(video), tries: 0 };
        p.timer = setInterval(function () {
            var inner = document.querySelector('.videoSubtitlesInner');
            if (inner && inner !== p.inner) {
                endProbe(p, 'fixed');
            } else if (manualTracksShowing(video).some(function (t) { return p.shown.indexOf(t) < 0; })) {
                endProbe(p, 'bug');
            } else if (++p.tries >= 40 || !video.isConnected) {
                endProbe(p, null); // no subtitles in 10 s, or the video closed: next video, or next subtitle track
            }
        }, 250);
        return true;
    }

    function endProbe(p, result) {
        clearInterval(p.timer);
        if (probe === p) {
            probe = null;
        }
        if (!result) {
            return;
        }
        probed = true;
        if (result === 'bug') {
            bug('native-subtitles', 'subtitle styling Auto: the browser\'s text track (' + browserName() + ')');
        } else {
            fixed('native-subtitles', 'subtitle styling Auto: Jellyfin\'s subtitle element (' + browserName() + ')');
        }
    }

    function hookSubtitleStyling() {
        afterMethod(window.Storage && window.Storage.prototype, 'getItem', '__wcfSubtitles', function (storage, args, value) {
            if (isSubtitleKey(args[0]) && storage === window.localStorage) {
                return subtitleStylingRead(value);
            }
        }, 'Storage.getItem');
    }

    FIXES['native-subtitles'] = function () {
        // Only where the bug is (desktop Chromium), and only while repairing or checking: elsewhere storage reads go
        // straight to the browser.
        if (repairing('native-subtitles') && desktopChromium()) {
            hookSubtitleStyling(); // before jellyfin-web reads its settings
        }
    };

    // ================================================================== fix: letter-bar: jellyfin-web #8562
    //
    // Library pages (movies, shows, music) on windows from about 610 to 775 px tall, as on 1366×768 laptops and many
    // phones: the letter bar beside the items runs off both ends, "#" and "A" under the top bar, where they can't be
    // clicked, and "Y" and "Z" below the window. The bar (AlphabetPicker.tsx) centres its letters in a fixed box from
    // under the top bar to the bottom of the window, and nothing keeps them to that box's height. Here they are kept
    // inside it, scrolling when they don't fit: one style rule, as jellyfin-web #8598 proposes.
    // Checking: a letter bar shown whose letters don't fit its box is the situation. Jellyfin's own layout is looked at
    // with the rule taken off for a moment (within one script step, so nothing is drawn without it): letters running
    // out of the box are the bug, letters kept inside it (or scrolling in it) are a clean pass. Watching (off): the bug
    // is reported, and the rule is on from then. A bar is noticed as it is shown, through a 1 ms style animation of this
    // script's (animationstart), and looked at that once; the rule mattering then counts as stepping in (with the fix
    // simply on, that is the letters scrolling in their space: Jellyfin's own layout is looked at only for checks). The
    // letters are the bar's one child (MUI's Paper), found by jellyfin-web's own class for the bar, not MUI's.
    var LETTER_BAR = 'wcf-letter-bar', LETTER_BAR_SHOWN = 'wcf-letter-bar-shown';

    function letterBarShown(e) {
        var letters = e.animationName === LETTER_BAR_SHOWN && e.target ? e.target.firstElementChild : null, box = e.target;
        if (!letters) {
            return;
        }
        if (fixing('letter-bar')) {
            if (letters.scrollHeight > letters.clientHeight + 1) {
                applied('letter-bar', 'kept the letter bar inside its space (' + letters.scrollHeight + ' px of letters in ' + letters.clientHeight + ' px)');
            }
            return;
        }
        var seen = withoutClass(LETTER_BAR, function () {
            var b = box.getBoundingClientRect(), p = letters.getBoundingClientRect();
            return { box: b, top: p.top, bottom: p.bottom, needs: Math.max(p.height, letters.scrollHeight), scroll: getComputedStyle(letters).overflowY };
        });
        if (!(seen.box.height > 0) || seen.needs <= seen.box.height + 1) {
            return; // the letters fit: nothing to tell
        }
        var size = Math.round(seen.needs) + ' px of letters in ' + Math.round(seen.box.height) + ' px';
        if (seen.scroll === 'auto' || seen.scroll === 'scroll' || (seen.top >= seen.box.top - 1 && seen.bottom <= seen.box.bottom + 1)) {
            evidence('letter-bar', 'clean', 'Jellyfin kept the letter bar inside its space (' + size + ')');
            return;
        }
        evidence('letter-bar', 'bug', 'the letter bar ran off its space (' + size + ')');
        if (ruleOn('letter-bar')) {
            applied('letter-bar', 'kept the letter bar inside its space (' + size + ')');
        }
    }

    FIXES['letter-bar'] = function () {
        // The class on <html> beats MUI's overflow: hidden on the bar's Paper.
        addStyle('.' + LETTER_BAR + ' .alphaPicker-fixed-right > * { max-height: 100%; overflow-y: auto; overflow-x: hidden; }\n' +
            '@keyframes ' + LETTER_BAR_SHOWN + ' { from { opacity: 1; } to { opacity: 1; } }\n' +
            '.alphaPicker-fixed-right { animation: ' + LETTER_BAR_SHOWN + ' 1ms; }');
        ruleOn('letter-bar');
        // Each bar shown is looked at once: for checks, and to count the times the rule mattered.
        document.addEventListener('animationstart', letterBarShown, true);
    };

    // ================================================================== fix: card-overlay: jellyfin-web #8542
    //
    // Computers (the desktop layout): after a click on a button over a card's picture (mark played, favourite, the ⋮
    // menu), the picture stays darkened with its buttons showing once the mouse has moved away. card.scss shows that
    // overlay for .card-hoverable:hover and :focus-within, the latter for keyboard focus, but a mouse click focuses the
    // button too, and it keeps the focus. Here the overlay of a card the mouse has left fades out when the focus in it
    // didn't come from the keyboard (no :focus-visible inside); keyboard focus still shows it. One style rule, only in
    // browsers that have :has() (others would ignore it).
    // Checking: the mouse leaving a card after a click on one of its overlay's buttons, with the focus still on it, is
    // the situation. Jellyfin's own overlay is looked at with the rule taken off for a moment: still shown is the bug,
    // hidden is a clean pass. Watching (off): the bug is reported, and the rule is on from then. The rule mattering
    // counts as stepping in (with the fix simply on, the situation itself: Jellyfin's overlay is looked at only for checks).
    var CARD_OVERLAY = 'wcf-card-overlay';

    // Jellyfin's own opacity for the overlay, without this fix's rule and without a transition in the way.
    function jellyfinOverlay(overlay) {
        var transition = overlay.style.transition;
        overlay.style.transition = 'none';
        try {
            return withoutClass(CARD_OVERLAY, function () {
                return parseFloat(getComputedStyle(overlay).opacity);
            });
        } finally {
            void getComputedStyle(overlay).opacity; // settled with the rule back, before transitions return
            overlay.style.transition = transition;
        }
    }

    function cardLeft(card) {
        var focused = document.activeElement, overlay = card.querySelector('.cardOverlayContainer');
        if (!overlay || !card.isConnected || !focused || !card.contains(focused) || card.matches(':hover') || focused.matches(':focus-visible')) {
            return; // the focus moved on, the mouse is back, or the focus is the keyboard's: Jellyfin shows it as meant
        }
        if (fixing('card-overlay')) {
            applied('card-overlay', 'hid a card\'s overlay a click had kept showing'); // the rule's situation: it mattered
            return;
        }
        if (!(jellyfinOverlay(overlay) > 0.5)) {
            evidence('card-overlay', 'clean', 'Jellyfin hid a card\'s overlay after a click and the mouse leaving');
            return;
        }
        evidence('card-overlay', 'bug', 'a card\'s overlay stayed after a click and the mouse leaving');
        if (ruleOn('card-overlay')) {
            applied('card-overlay', 'hid a card\'s overlay a click had kept showing');
        }
    }

    // A pointer click (not the keyboard's: detail 0) on a button over a card's picture: looked at once the mouse leaves.
    function cardClicked(e) {
        var button = e.detail > 0 && e.target && e.target.closest ? e.target.closest('button') : null;
        var card = button && button.closest('.cardOverlayContainer') ? button.closest('.card-hoverable') : null;
        if (!card || card.__wcfOverlay) {
            return;
        }
        card.__wcfOverlay = true;
        card.addEventListener('pointerleave', function () {
            card.__wcfOverlay = false;
            setTimeout(function () { cardLeft(card); }, 0); // once the hover has gone
        }, { once: true });
    }

    // :has() (every browser with it has :focus-visible too).
    function hasSelector() {
        try {
            return !!(window.CSS && CSS.supports && CSS.supports('selector(:has(*))'));
        } catch (e) {
            return false;
        }
    }

    FIXES['card-overlay'] = function () {
        if (!hasSelector()) {
            return; // without :has() the rule can't tell keyboard focus from a click: Jellyfin's behaviour stays
        }
        var card = '.' + CARD_OVERLAY + ' .card-hoverable:focus-within:not(:hover):not(:has(:focus-visible)) ';
        addStyle(card + '.cardOverlayContainer, ' + card + '.cardOverlayButton-hover { opacity: 0; }');
        ruleOn('card-overlay');
        // Clicks on a card's buttons are looked at: for checks, and to count the times the rule mattered.
        document.addEventListener('click', cardClicked, true);
    };

    // ================================================================== fix: kde-media-keys: jellyfin-web #5208, #5087
    //
    // KDE Plasma with the Plasma Browser Integration extension (Firefox, Chrome and other Chromium browsers): once
    // Jellyfin has changed page, Plasma's media widget and the media keys still show the track and Play/Pause works, but
    // Next and Previous are greyed out until the page is reloaded. viewManager.js (dispatchViewEvent) sends "pagehide"
    // from the old view on every change of view (legacy pages as they change, React pages through Page.tsx's hideView())
    // as a CustomEvent with bubbles: true, so it reaches window. The extension's content script listens for pagehide on
    // window, the browser's sign of the page going away: it tells Plasma the player is gone and empties its list of the
    // page's media session actions. Its page script sends that list again only when navigator.mediaSession's
    // setActionHandler changes it, and jellyfin-web sets its handlers once, at start-up (mediaSessionSubscriber.ts), so
    // Next and Previous stay gone. Here a pagehide from one of the page's elements stops at the document, short of
    // window: jellyfin-web listens for its page events only on the document (pageClassOn, pageIdOn, jQuery's delegation),
    // plugin pages on their views, and those listeners still hear it. The browser's real pagehide is fired on window
    // alone, so this never sees it. Only where the extension's media session shim is on the page: its page script
    // replaces setActionHandler with its own and defines metadata and playbackState as accessors, all own properties of
    // navigator.mediaSession (a browser's own are on MediaSession's prototype). An own setActionHandler alone isn't
    // the extension: another plugin may wrap it too, for chapter keys (0.16.0.0 took every browser with one for Plasma's).
    // The extension listens for none of jellyfin-web's other page events (pagebeforehide, pageshow), and they are left
    // as they are.
    // Checking: a page change (jellyfin-web's viewhide, sent just before its pagehide) with the shim on the page is the
    // situation; its pagehide reaching the document on its way to window is the bug (and it stops there, as the fix
    // always does), none on its way there a clean pass. Watching (off): the bug is caught at the document as well, so it
    // is reported, and the fix is back on, before window hears that pagehide.
    // checking: a page change being looked at, until its pagehide or a moment without one
    var pageChange = null;

    // The Plasma Browser Integration's shim of the media session, on this page: its own setActionHandler and its
    // playbackState accessor. Another plugin may wrap setActionHandler too, and add an own metadata accessor (for lock
    // screen chapters, over a browser's own session only: the shim's metadata isn't configurable), but the playback state
    // is the browser's to keep, so an own playbackState still tells the shim apart.
    function mediaSessionShim() {
        var session = navigator.mediaSession;
        if (!session || !Object.prototype.hasOwnProperty.call(session, 'setActionHandler')) {
            return false;
        }
        var state = Object.getOwnPropertyDescriptor(session, 'playbackState');
        return !!state && typeof state.get === 'function';
    }

    // jellyfin-web's page-change pagehide (a CustomEvent from a view), on its way to window.
    function onPageHide(e) {
        if (!(e instanceof CustomEvent) || e.target.nodeType !== 1 || !mediaSessionShim()) {
            return;
        }
        if (pageChange) {
            pageChange.reached = true;
        }
        if (!bug('kde-media-keys', 'a page change sent pagehide on to the window, where the Plasma Browser Integration takes it for the page closing')) {
            return;
        }
        // the document's other listeners still hear it, window's don't
        e.stopPropagation();
        applied('kde-media-keys', 'kept a page change\'s pagehide from the window, so the Plasma Browser Integration keeps Next and Previous');
    }

    // A page change (checking): judged once its pagehide, sent in the same step, has had its turn.
    function onViewHide() {
        if (pageChange || !mediaSessionShim()) {
            return;
        }
        var look = pageChange = { reached: false };
        setTimeout(function () {
            pageChange = null;
            if (!look.reached) {
                evidence('kde-media-keys', 'clean', 'a page change sent no pagehide on to the window');
            }
        }, 0);
    }

    FIXES['kde-media-keys'] = function () {
        if (androidApp()) {
            return; // no browser extensions in the app
        }
        // as it bubbles: listeners on the views have heard it
        document.addEventListener('pagehide', onPageHide);
        if (checking('kde-media-keys')) {
            // capturing: heard however Jellyfin sends it
            document.addEventListener('viewhide', onViewHide, true);
        }
    };

    // ================================================================== fix: episode-end: jellyfin-desktop #634
    //
    // Jellyfin Desktop (formerly Jellyfin Media Player) with its own player (mpv): with "Play next episode
    // automatically" off, an episode that ends with the next one queued leaves its player behind. The video page stays
    // on a black screen, and after Back the player's black container and the scroll bar it hid (body.hide-scroll) stay,
    // until something else plays. playbackManager's onPlaybackStopped destroys an ended player only when nothing is to
    // play next; with a next video queued it keeps the player for nextTrack(), which it calls only with autoplay on,
    // and the video page stays open (it goes back only when the next item isn't a video). As that page closes, its
    // onViewHideStopPlayback stops the player (playbackManager.stop, whose stop event has playbackManager destroy and
    // drop it) only if playbackManager.isPlayingVideo(), which goes by the player's currentSrc(). jellyfin-web's own
    // html player keeps that in a private field its end handler never clears (htmlMediaHelper's onEndedInternal clears
    // _currentSrc), so in browsers it still counts as playing and is stopped then; the app's mpv player empties
    // currentSrc() as it ends, so nothing stops it.
    // Here, when the video page starts closing (its viewbeforehide, heard on the document ahead of the page's own
    // handler) after such an end, the player is looked at once jellyfin-web has had its turn: still playbackManager's
    // current player on the ended episode, it gets the call the page makes for a video that plays,
    // playbackManager.stop(player). Not when jellyfin-web's own test sees it playing (it stops it itself then: its html
    // player), nor once something started playing, or the next or previous item was asked for (nextTrack,
    // previousTrack: the up-next prompt, the page's buttons, autoplay, when playbackManager has one to play), which may
    // still be on its way. The page staying
    // open at the end is left as Jellyfin has it (its Next button still plays the next episode there). Only in the
    // desktop app (window.jmpInfo, set by its script as each page is created, ahead of this one), and only for
    // Jellyfin's own video players there (its mpv player, jellyfin-web's html one): another plugin's player is that
    // plugin's to stop.
    // Checking: the video page closing after such an end, with jellyfin-web's own test missing the ended player (or the
    // player let go already), is the situation; the player let go with nothing of it left (no .videoPlayerContainer, no
    // hide-scroll) is a clean pass, still current on the ended episode is the bug. jellyfin-web's html player (mpv
    // turned off in the app) passes that test and is stopped by jellyfin-web, which says nothing about this bug; the
    // app's mpv player passing it (keeping its currentSrc at the end, as the html player does) is the app without the
    // bug, a clean pass once jellyfin-web has let it go.
    // Watching (off): the leftover is reported, and stopped.
    // { pm, player, id }: an episode that ended with the next video queued, until the next start, stop, Next or Previous
    var endedEpisode = null;
    var MPV_PLAYER = 'mpvvideoplayer'; // the app's player (its mpvVideoPlayer.js)
    var EPISODE_PLAYERS = [MPV_PLAYER, 'htmlvideoplayer']; // Jellyfin's own video players in the desktop app

    // Jellyfin Desktop: its script, run as each page is created (ahead of this one), sets window.jmpInfo.
    function desktopApp() {
        return !!window.jmpInfo;
    }

    function currentId(pm, player) {
        var item = typeof pm.currentItem === 'function' ? pm.currentItem(player) : null;
        return item ? idOf(item.Id) : '';
    }

    // What a video player left on the page: its container, the scroll bar it hid.
    function playerLeftovers() {
        var left = [];
        if (document.querySelector('.videoPlayerContainer')) {
            left.push('its container');
        }
        if (document.body && document.body.classList.contains('hide-scroll')) {
            left.push('hide-scroll');
        }
        return left;
    }

    // playbackManager's stop: one of Jellyfin's video players' that names a next video notes the episode; any other
    // forgets it.
    function onEpisodeStop(pm, info) {
        var player = info && info.player, item = info && info.state && info.state.NowPlayingItem;
        var ours = jellyfinPlayer(player) && EPISODE_PLAYERS.indexOf(player.id) >= 0;
        endedEpisode = ours && info.nextItem && info.nextMediaType === 'Video' && item
            ? { pm: pm, player: player, id: idOf(item.Id) } : null;
    }

    // Whether playbackManager's nextTrack or previousTrack plays another item, as they work it out (Previous on the
    // first item does nothing); where that can't be told, that it does.
    function playsAnother(pm, name, player) {
        try {
            if (name === 'previousTrack') {
                return typeof pm.getCurrentPlaylistIndex !== 'function' || pm.getCurrentPlaylistIndex(player) > 0;
            }
            var queue = pm._playQueueManager;
            return !queue || typeof queue.getNextItemInfo !== 'function' || !!queue.getNextItemInfo();
        } catch (e) {
            return true;
        }
    }

    // The video page starting to close (onVideoPageClosing: ahead of the page's own handler).
    function episodePageClosing() {
        var ended = endedEpisode;
        if (!ended) {
            return;
        }
        var seenPlaying = false;
        try {
            var current = ended.pm.getCurrentPlayer();
            seenPlaying = current === ended.player && ended.pm.isPlayingVideo();
            if (seenPlaying ? ended.player.id !== MPV_PLAYER : current && current !== ended.player) {
                return; // jellyfin-web sees it playing and stops it itself (its html player), or another player is on
            }
        } catch (e2) {
            return;
        }
        setTimeout(function () { // after jellyfin-web's own handlers
            judgeEpisodeEnd(ended, seenPlaying);
        }, 0);
    }

    // seenPlaying: jellyfin-web's own test saw the app's mpv player playing, so stopped it itself: only a clean pass to tell.
    function judgeEpisodeEnd(ended, seenPlaying) {
        if (endedEpisode === ended) {
            endedEpisode = null;
        }
        var pm = ended.pm, player = ended.player;
        try {
            var current = pm.getCurrentPlayer();
            if (current !== player) {
                if (!current && !playerLeftovers().length) {
                    evidence('episode-end', 'clean', 'Jellyfin let go of an ended episode\'s player as the video page closed');
                }
                return;
            }
            if (seenPlaying || currentId(pm, player) !== ended.id) {
                return; // something else on it by now
            }
        } catch (e) {
            return;
        }
        var left = playerLeftovers();
        if (!bug('episode-end', 'an ended episode\'s player stayed current after the video page closed' +
            (left.length ? ' (' + left.join(', ') + ' left)' : '')) || typeof pm.stop !== 'function') {
            return;
        }
        try {
            ignoreFailure(pm.stop(player));
        } catch (e) {
            say('episode-end: ' + message(e));
        }
        applied('episode-end', 'stopped the player an ended episode left behind after the video page closed' +
            (pm.getCurrentPlayer() === player ? ' (it stayed current)' : ''));
    }

    FIXES['episode-end'] = function () {
        if (!desktopApp()) {
            return; // jellyfin-web's own html player is stopped as the page closes
        }
        withPlaybackManager(function (pm) {
            onPlaybackEvent(pm, 'playbackstop', function (e, info) { onEpisodeStop(pm, info); });
            onPlaybackEvent(pm, 'playbackstart', function () { endedEpisode = null; });
            // instance methods, which playbackManager's own autoplay calls through `self` too
            ['nextTrack', 'previousTrack'].forEach(function (name) {
                beforeMethod(pm, name, function (self, args) {
                    if (endedEpisode && playsAnother(pm, name, args[0])) {
                        endedEpisode = null;
                    }
                });
            });
        });
        onVideoPageClosing(episodePageClosing);
    };

    // ================================================================== fix: queue-space: not reported
    //
    // Any device with a keyboard: on Now Playing (#/queue), a space typed in a field of a dialog opened over the page
    // plays or pauses instead and is never typed, and a checkbox there never ticks with the space bar. Jellyfin's own
    // case is the Name of the playlist editor that Now Playing's Save opens (remotecontrol.js savePlaylist,
    // components/playlisteditor/playlisteditor.ts, #txtNewPlaylistName). The page's controller
    // (apps/legacy/controllers/playback/queue/index.js) listens for keydown on the document from the page's viewshow to
    // its viewbeforehide, and takes every keyCode 32 whose target isn't a BUTTON for playbackManager.playPause, with
    // preventDefault and stopPropagation; a dialog leaves the page shown beneath it, so the dialog's fields get no
    // space. Phones' on-screen keyboards mostly send keyCode 229, which the page doesn't take.
    // Here a space (keyCode 32, without Ctrl, Alt or Meta) pressed in a field that a space types in or ticks (an input
    // other than a slider, a colour or file picker or a button, a textarea, a select, editable text), while Now Playing
    // is the page shown (its #nowPlayingPage without jellyfin-web's `hide`: the page's listener is there), stops at the
    // root element as it bubbles, short of the document's listeners: it types or ticks as ever, nothing cancels it,
    // nothing plays or pauses. On the page itself, its sliders and its buttons the space bar stays play/pause, as
    // Jellyfin means it. The listener goes on the root element once the page has loaded, after the other scripts' own: a
    // space whose propagation another listener there stopped first (another plugin's, for its own fields) is left as it is.
    // Checking: such a space is the situation. Before it stops, a copy of it goes to the same field: an untrusted keydown
    // with keyCode 32, which types and ticks nothing, while playbackManager.playPause is a recorder, so nothing plays or
    // pauses. Jellyfin playing or pausing, or cancelling the copy at the document, is the bug; the copy reaching the
    // document's listeners with neither is a clean pass; stopped short of the document (by another listener on its way,
    // cancelled or not) it tells nothing.
    // Watching (off): the same copy goes first; the bug brings the fix back on and that space is typed, else the space
    // goes on to Jellyfin as it is. A kind of field (a text input, a checkbox, a textarea...) found taken isn't tried
    // again on the page, nor one found left alone within the hour (a clean pass is sent at most once an hour): a
    // Jellyfin that took the copy some other way than playbackManager's playPause would act on it once at most. A
    // checkbox or a radio button gets no copy: jellyfin-web's own (emby-checkbox, emby-radio) tick themselves on a space
    // on Tizen, where a copy would tick one and the space after it untick it; a space there tells nothing.
    var SPACE_NOT_TYPED = /^(range|button|submit|reset|image|color|file)$/;
    var SPACE_TICKS = /^(checkbox|radio)$/;
    var spaceCopy = null;   // a check's copy of a space, while it goes
    var spaceTaken = {}, spaceLeft = {}; // a kind of field -> Jellyfin took the copy on this page; left it alone, when

    // The kind of field t is, where a space types or ticks: an input's type, 'textarea', 'select' or 'editable'; else ''.
    function spaceField(t) {
        if (!t || t.nodeType !== 1) {
            return '';
        }
        if (t.tagName === 'INPUT') {
            var type = String(t.type || 'text').toLowerCase();
            return SPACE_NOT_TYPED.test(type) ? '' : type;
        }
        return t.tagName === 'TEXTAREA' ? 'textarea' : t.tagName === 'SELECT' ? 'select' : t.isContentEditable ? 'editable' : '';
    }

    function spaceFieldWords(kind, t) {
        var words = kind === 'textarea' ? 'a text box' : kind === 'select' ? 'a list' : kind === 'editable' ? 'editable text'
            : kind === 'checkbox' || kind === 'radio' ? 'a ' + kind : 'a ' + kind + ' field';
        return words + (t.id ? ' (#' + t.id + ')' : '');
    }

    // Now Playing is the page shown: jellyfin-web hides every other page it keeps with `hide`. One selector, ending in the
    // page's id, which browsers look up rather than walk the page for.
    function nowPlayingShown() {
        return !!document.querySelector('#nowPlayingPage:not(.hide)');
    }

    // Checking or watching: what Jellyfin does with a space in field t, seen with a copy of it sent to t: 'played' (it
    // called playbackManager's playPause, a recorder meanwhile), 'cancelled', 'left' (the copy reached the document's
    // listeners, neither happened), or '' when that can't be told (no playbackManager yet, the copy stopped short of the
    // document). An untrusted event has no default action: the copy types and ticks nothing.
    function trySpace(t) {
        var pm = foundPm, copy, played = false, reached = false;
        if (!pm || typeof pm.playPause !== 'function') {
            return '';
        }
        try {
            copy = new KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32, bubbles: true, cancelable: true, view: window });
            if (copy.keyCode !== 32) {
                Object.defineProperty(copy, 'keyCode', { get: function () { return 32; } });
            }
        } catch (e) {
            return '';
        }
        // added after the page's listener on the document, so it runs after it there, even once that stopped the copy
        var heard = function (e) {
            reached = reached || e === copy;
        };
        document.addEventListener('keydown', heard);
        spaceCopy = copy;
        try {
            whileSwapped(pm, 'playPause', function () {
                return function () { played = true; };
            }, function () {
                t.dispatchEvent(copy);
            });
        } catch (e) {
            return '';
        } finally {
            spaceCopy = null;
            document.removeEventListener('keydown', heard);
        }
        // cancelled short of the document (a field's own listener, another plugin's) is someone else's: it tells nothing
        return played ? 'played' : !reached ? '' : copy.defaultPrevented ? 'cancelled' : 'left';
    }

    // A key pressed anywhere, heard on the root element as it bubbles: after the field's and the dialog's own listeners,
    // before the document's.
    function onQueueSpace(e) {
        if (e.keyCode !== 32 || e === spaceCopy || e.cancelBubble || e.ctrlKey || e.altKey || e.metaKey) {
            return;
        }
        var t = e.target, kind = spaceField(t);
        if (!kind || !nowPlayingShown()) {
            return;
        }
        var field = spaceFieldWords(kind, t);
        // unknown: not switched on, and this kind of field not found taken; left: found left alone within the hour
        var unknown = !fixing('queue-space') && !spaceTaken[kind];
        var left = unknown && Date.now() - (spaceLeft[kind] || 0) < CLEAN_EVERY;
        if (unknown && !left && !e.repeat && !SPACE_TICKS.test(kind)) {
            var seen = trySpace(t);
            if (seen === 'left') {
                left = true;
                spaceLeft[kind] = Date.now();
                evidence('queue-space', 'clean', 'Jellyfin left a space pressed in ' + field + ' over Now Playing to the field');
            } else if (seen) {
                spaceTaken[kind] = true;
                bug('queue-space', seen === 'played' ? 'Jellyfin took a space pressed in ' + field + ' over Now Playing for play/pause'
                    : 'a space pressed in ' + field + ' over Now Playing was cancelled');
            }
        }
        if (!repairing('queue-space')) {
            return; // watching: Jellyfin's, as it is
        }
        e.stopPropagation();
        if (!left && !e.repeat) {
            applied('queue-space', 'kept a space pressed in ' + field + ' over Now Playing from play/pause');
        }
    }

    FIXES['queue-space'] = function () {
        if (!fixing('queue-space')) {
            withPlaybackManager(noop); // foundPm, for the copy a check or a watch sends
        }
        // Added once the page has loaded, after every script in it (other plugins' too): a listener another plugin puts on
        // the root element for its own fields runs first, and a space it stops is left to it (cancelBubble).
        var listen = function () {
            document.documentElement.addEventListener('keydown', onQueueSpace);
        };
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', listen);
        } else {
            listen();
        }
    };

    // ################################################################## fixes for every device

    // ================================================================== fix: subtitle-offset: jellyfin-web #3783
    //
    // The subtitle offset box in the player takes any number, but Enter hands it to the slider beside it
    // (subtitlesync.js: subtitleSyncSlider.updateOffset), a range input limited to -30..+30 s, which clamps it: 45
    // becomes 30, the player gets 30, and the box then shows 30s. The video page's G and H keys (video/index.js:
    // decrementOffset, incrementOffset) go through the same updateOffset, and stop at 30 the same way.
    // updateOffset is the slider's own property, set as Jellyfin builds the subtitle sync UI (init, once a video page).
    // A setter for it on HTMLInputElement.prototype takes that assignment and puts a wrapper there instead, so every
    // offset asked for passes through it: one beyond the slider's range has the range widened to hold it, then
    // Jellyfin's updateOffset sets it, once.
    // Checking: an offset asked for beyond 30 s either way (the range jellyfin-web 12.x gives the slider) is the
    // situation. Jellyfin's updateOffset runs as it is; the slider keeping it is a clean pass, cutting it back is the bug
    // (and it is set again with the range widened, as the fix always does, and from then on for that slider). Watching
    // (off): the same, without the clean pass; a cut is reported, set again, and the fix is back on.
    var OFFSET_LIMIT = 30; // the slider's range in jellyfin-web 12.x (subtitlesync.template.html), either way

    // Half the slider's step: what it rounds a value by (0.1 s steps), however wide its range.
    function offsetSlack(slider) {
        var step = parseFloat(slider.step);
        return (step > 0 ? step / 2 : 0) + 1e-6;
    }

    // Widens the slider's range to hold value (to whole seconds, so its 0.1 s steps from min stay on tenths); whether it
    // had to, for a value beyond the range by more than the slider rounds. A value too large for a number (Infinity, from
    // some 300 digits typed) is left to Jellyfin, whose slider can't hold it at any range.
    function widenOffset(slider, value) {
        var min = parseFloat(slider.min), max = parseFloat(slider.max), slack = offsetSlack(slider);
        if (!isFinite(value) || isNaN(min) || isNaN(max) || (value >= min - slack && value <= max + slack)) {
            return false;
        }
        slider.min = String(Math.min(min, Math.floor(value)));
        slider.max = String(Math.max(max, Math.ceil(value)));
        return true;
    }

    // Checking, Jellyfin's updateOffset having run: whether its slider cut asked short and the fix widened it, for
    // Jellyfin's to run again.
    function offsetCutShort(slider, asked) {
        if (!isFinite(asked) || Math.abs(asked) <= OFFSET_LIMIT + offsetSlack(slider)) {
            return false; // within Jellyfin's 30 s, or no number to keep: nothing to see
        }
        var got = parseFloat(slider.value);
        if (Math.abs(got - asked) <= offsetSlack(slider)) {
            evidence('subtitle-offset', 'clean', 'Jellyfin kept a subtitle offset of ' + asked + ' s');
            return false;
        }
        return bug('subtitle-offset', 'a subtitle offset of ' + asked + ' s came back as ' + got + ' s') && widenOffset(slider, asked);
    }

    // Jellyfin's updateOffset for one slider (update), wrapped.
    function offsetWrapper(slider, update) {
        var range = slider.min + '..' + slider.max; // Jellyfin's own, as it gives the slider its updateOffset
        var widened = false; // the fix widened this slider's range: from then on it repairs it without looking
        var stretched = function (asked) {
            widened = true;
            applied('subtitle-offset', 'subtitle offset ' + asked + ' s kept (the slider stops at ' + range + ' s)');
        };
        var wrapped = function (sliderValue) {
            var asked = sliderValue === undefined ? 0 : parseFloat(sliderValue); // as Jellyfin's: none is 0
            var result;
            if (fixing('subtitle-offset') || widened) {
                var widen = attempt('the subtitle offset', widenOffset, [slider, asked]); // failing, Jellyfin's as it is
                result = update.apply(this, arguments);
                if (widen) {
                    stretched(asked);
                }
                return result;
            }
            result = update.apply(this, arguments);
            if (attempt('the subtitle offset', offsetCutShort, [slider, asked])) { // failing, as Jellyfin left it
                widened = true; // repaired from then on, even if Jellyfin's own fails now
                try { // a step the fix takes: failing, listed, and the first answer, as Jellyfin left it
                    result = update.apply(this, arguments);
                    stretched(asked);
                } catch (e) {
                    hookFailed('the subtitle offset', e);
                }
            }
            return result;
        };
        wrapped.__wcfOffset = true;
        return keepMarks(wrapped, update);
    }

    FIXES['subtitle-offset'] = function () {
        var proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
        if (!proto || Object.getOwnPropertyDescriptor(proto, 'updateOffset')) {
            return;
        }
        // An input's updateOffset becomes its own property, as a plain assignment makes it; the subtitle slider's wrapped.
        Object.defineProperty(proto, 'updateOffset', {
            configurable: true,
            get: function () { return undefined; },
            set: function (fn) {
                var own = fn;
                try {
                    if (typeof fn === 'function' && this.classList.contains('subtitleSyncSlider')) {
                        own = offsetWrapper(this, fn);
                    }
                } catch (e) { /* not an element (an object made from the prototype): as given */ }
                Object.defineProperty(this, 'updateOffset', { value: own, writable: true, configurable: true, enumerable: true });
            }
        });
    };

    // ================================================================== fix: dashboard-pages: jellyfin-web #8190
    //
    // Dashboard: "Unexpected Application Error! r.map is not a function". The dashboard's menu lists plugin pages from
    // GET /web/ConfigurationPages (PluginDrawerSection.tsx: pagesInfo?.map). When that answer isn't JSON (an empty body,
    // or index.html from a reverse proxy that serves /web/ itself), axios hands back the text as it is
    // (silentJSONParsing), and .map on text throws. react-query keeps the text in its IndexedDB cache
    // (jellyfin-query-cache, up to a day), and the dashboard crashes on it before fetching again: broken until the cache
    // is cleared. Here such an answer reads as an empty list (no plugin pages in the menu instead of a crash), and at
    // start-up a saved non-list for ConfigurationPages is dropped from the cache before jellyfin-web restores it.
    // While this fix is on, no such answer reaches the cache, so the cache is looked through once a week (and at the
    // first page load after the fix was off, when answers went in as they came).
    // No checks: an answer like that shows only that the situation came up, not what Jellyfin would do with it, and
    // finding out would mean letting the dashboard crash. A plugin update retires it once Jellyfin has fixed it.
    var PAGES_URL = /\/web\/ConfigurationPages(\?|$)/i;
    var PAGES_SCAN_KEY = 'wcf-pages-scan', PAGES_SCAN_EVERY = 7 * 24 * 3600000; // localStorage: when the cache was looked through
    var pagesGuarded = false; // whether the plugin page list's answers are read through this fix on this page

    function jsonList(text) {
        try {
            return Array.isArray(JSON.parse(text));
        } catch (e) {
            return false;
        }
    }

    function whatCame(text) {
        if (!text) {
            return 'an empty answer';
        }
        return /^\s*</.test(text) ? 'a web page (a reverse proxy serving /web/ itself?)' : 'an answer that isn\'t JSON';
    }

    // Whether the plugin page list's answers are read through this fix from now on.
    function hookPagesRequests() {
        var X = window.XMLHttpRequest, proto = X && X.prototype;
        if (!proto || typeof proto.open !== 'function' || !wrapGetter(proto, 'responseText', pagesText)) {
            return false;
        }
        onXhrOpen(function (xhr, method, url) {
            xhr.__wcfPages = method === 'GET' && PAGES_URL.test(url);
        });
        return true;
    }

    // A request's responseText: the plugin page list's, when it isn't a list, read as an empty one.
    function pagesText(xhr, text) {
        if (xhr.__wcfPages && xhr.readyState === 4 && xhr.status >= 200 && xhr.status < 300 && !jsonList(text)) {
            if (!xhr.__wcfPagesSeen) {
                xhr.__wcfPagesSeen = true;
                applied('dashboard-pages', 'the plugin page list came back as ' + whatCame(text) + ' (HTTP ' + xhr.status + '): read as an empty list');
            }
            return '[]';
        }
        return text;
    }

    // Whether the saved cache is due a look: not looked through on this device since the fix was last off, or a week
    // ago. Without storage, every page load (the look itself is harmless).
    function pagesScanDue() {
        try {
            var last = Number(window.localStorage.getItem(PAGES_SCAN_KEY)), now = Date.now();
            return !(last > 0 && now >= last && now - last < PAGES_SCAN_EVERY);
        } catch (e) {
            return true;
        }
    }

    // at: when the cache was looked through; null: answers go into it unguarded, so it is due a look.
    function notePagesScan(at) {
        try {
            if (at) {
                window.localStorage.setItem(PAGES_SCAN_KEY, String(at));
            } else {
                window.localStorage.removeItem(PAGES_SCAN_KEY);
            }
        } catch (e) { /* no storage: looked through at every page load */ }
    }

    // idb-keyval's default store, as jellyfin-web's query persister uses it (utils/query/queryClient.ts).
    function dropSavedBadPages() {
        var idb, req;
        try {
            idb = window.indexedDB;
            req = idb && idb.open('keyval-store');
        } catch (e) {
            return;
        }
        if (!req) {
            return;
        }
        req.onupgradeneeded = function () {
            req.result.createObjectStore('keyval'); // nothing saved yet: set up as idb-keyval itself would
        };
        // failed: nothing to clean
        req.onerror = noop;
        req.onsuccess = function () {
            var db = req.result, tx;
            try {
                tx = db.transaction('keyval', 'readwrite'); // opened before jellyfin-web's: its read waits for this
            } catch (e) {
                db.close();
                return;
            }
            tx.oncomplete = tx.onabort = tx.onerror = function () { db.close(); };
            var store = tx.objectStore('keyval'), read = store.get('jellyfin-query-cache');
            read.onsuccess = function () {
                var saved = read.result, queries = saved && saved.clientState && saved.clientState.queries;
                if (pagesGuarded) {
                    notePagesScan(Date.now()); // nothing unguarded goes in from now on: good for the week
                }
                if (!Array.isArray(queries)) {
                    return;
                }
                var keep = queries.filter(function (q) {
                    var data = q && q.state && q.state.data;
                    return !(q && q.queryKey && q.queryKey[0] === 'ConfigurationPages' && data != null && !Array.isArray(data));
                });
                if (keep.length < queries.length) {
                    saved.clientState.queries = keep;
                    store.put(saved, 'jellyfin-query-cache');
                    applied('dashboard-pages', 'dropped a saved plugin page list that wasn\'t a list, so the dashboard fetches it afresh');
                }
            };
        };
    }

    FIXES['dashboard-pages'] = function () {
        if (repairing('dashboard-pages')) {
            pagesGuarded = hookPagesRequests();
            if (!pagesGuarded || pagesScanDue()) {
                dropSavedBadPages(); // before jellyfin-web restores its cache
            }
        }
    };
    AFTER_START.push(function () {
        if (!pagesGuarded) {
            notePagesScan(null); // off: the plugin page list goes into the cache as it comes, so it's due a look
        }
    });

    // ================================================================== fix: sidebar-links: not reported
    //
    // Dashboard: once a plugin is uninstalled or installed, the links of a plugin with several pages in the menu can show
    // twice, or stay after it is gone, until the page is reloaded. The menu keys each plugin page's link by its plugin
    // (PluginDrawerSection.tsx v12.4 line 49, key={pageInfo.PluginId}), so such a plugin's links share one key. React
    // matches links by key once the lists differ, holds one link a key there, and forgets the others without taking them
    // out of the page. Not reported to Jellyfin (no issue found).
    // Here the menu's own reading of the list (its query, ['ConfigurationPages', true]: useConfigurationPages.ts) gives
    // each page an id of its own: a default `select` for that query, which Jellyfin's options leave unset.
    // Nothing else reads that query, and the answer and the saved cache stay as they came. Links already shown under a
    // shared key can't be put right, so a menu already up when the cache is found is left as it is until the next load.
    // No checks: a list changing like that shows only that the situation came up, not what Jellyfin would do with it.
    var MENU_PAGES = ['ConfigurationPages', true];
    var menuPages = null; // the list the menu was last given, as it came

    // Whether React, going from the list before to after, would leave links in the page: it goes through both in step
    // until the keys differ, and from there on two links under one key in before are one too many.
    function wouldLeaveLinks(before, after) {
        var i = 0, seen = {};
        while (i < before.length && i < after.length && before[i].PluginId === after[i].PluginId) {
            i++;
        }
        return i < after.length && before.slice(i).some(function (page) {
            var again = seen[page.PluginId];
            seen[page.PluginId] = true;
            return again;
        });
    }

    function menuList(pages) {
        if (!Array.isArray(pages)) {
            return pages; // dashboard-pages' part
        }
        // Counted only with the menu up: one drawn afresh has no links to leave.
        if (menuPages && wouldLeaveLinks(menuPages, pages) && document.querySelector('[aria-labelledby="plugins-subheader"]')) {
            applied('sidebar-links', 'kept the dashboard\'s menu from repeating or leaving links as its list of plugin pages changed');
        }
        menuPages = pages;
        var listed = {}; // how often each page came: twice with two copies of its plugin loaded
        return pages.map(function (page) {
            var id = page.PluginId + '/' + page.Name;
            listed[id] = (listed[id] || 0) + 1;
            return copyOf(page, { PluginId: id + '/' + listed[id] });
        });
    }

    FIXES['sidebar-links'] = function () {
        withQueryClient(function (client) {
            var shown = client.getQueryCache().findAll({ queryKey: MENU_PAGES }).some(watched);
            if (shown || typeof client.setQueryDefaults !== 'function') {
                return;
            }
            client.setQueryDefaults(MENU_PAGES, { select: function (pages) {
                return attempt('the dashboard\'s menu', menuList, [pages]) || pages; // thrown on, it would be the query's error
            } });
        });
    };

    // ================================================================== fix: user-policy: not reported
    //
    // Dashboard › Users › a user: after the Access tab (libraries, channels, devices) or the Parental Control tab
    // (maximum rating, tags, schedules) is saved, saving the Profile tab in the same visit silently puts those settings
    // back on the server, parental limits included. The user page (routes/users/edit.tsx) loads the user once through
    // the query cache (useUser, key ['User', id]); its tabs are one route (users/:userId/:tab), so it stays mounted and
    // doesn't fetch the user again. Profile (Profile.tsx) saves that cached user with its whole Policy (POST /Users/<id>,
    // then /Users/<id>/Policy). Access and Parental Control read the user afresh and save its policy (12.4:
    // ApiClient.updateUserPolicy, through fetch; master: the SDK's updateUserPolicy, through XMLHttpRequest) without
    // marking ['User', id] stale, so Profile sends back the policy from before. The cache keeps an answer a minute and
    // across reloads, so coming back to the user within that does the same. Not reported to Jellyfin.
    // Here a policy save the server accepted is looked at again half a second after its answer: the user's cached answer
    // still the one it was when the answer came, not marked stale and not being fetched, is marked stale (Jellyfin's own
    // invalidateQueries, that query only), so the page, while it shows, fetches the user again and Profile saves what
    // the server has. A user not cached, or one Jellyfin was already fetching anew or had marked stale when the answer
    // came (Profile's own save, whose first request does that), is left alone and tells nothing.
    // Checking: a policy save from the Access or Parental Control tab (the page's address says which) is the situation;
    // Jellyfin marking the user stale, fetching it or changing it within that half second is a clean pass. The answer
    // from before still cached is the bug (and it is marked stale, as the fix always does), after a policy save from
    // anywhere. Watching (off): the bug is reported and repaired, and the fix is on from then on.
    var POLICY_URL = /\/Users\/([^/?#]+)\/Policy(?:[?#]|$)/i;
    // after the save's answer: Jellyfin's own refresh comes within it (microtasks)
    var POLICY_JUDGE_AFTER = 500;
    // The user page's tabs that save policies (the address's last part), as their buttons name them.
    var POLICY_TABS = { access: 'Access', parentalcontrol: 'Parental Control' };

    // The user's own query (['User', id]) with an answer cached, or null.
    function cachedUser(client, userId) {
        return userQueries(client, userId, function (key) {
            return Array.isArray(key) && key.length === 2;
        }).filter(function (q) { return q.state.data; })[0] || null;
    }

    // A request being sent, if it saves a user's policy: whose, and the name of the user page's tab it is sent from (''
    // from anywhere else). Null for any other request.
    function policySave(method, url) {
        var m = method === 'POST' && POLICY_URL.exec(url);
        if (!m) {
            return null;
        }
        var id = m[1], tab = /#\/dashboard\/users\/[^/?#]+\/([^/?#]+)/i.exec(window.location.hash || '');
        try {
            id = decodeURIComponent(id);
        } catch (e) { /* as it is */ }
        tab = tab && tab[1].toLowerCase();
        return { user: idOf(id), tab: (tab && Object.prototype.hasOwnProperty.call(POLICY_TABS, tab) && POLICY_TABS[tab]) || '' };
    }

    // The server accepted a policy save: the user's cached answer is noted as it is now, before Jellyfin hears of it,
    // and judged POLICY_JUDGE_AFTER on.
    function policySaved(client, save) {
        var q = cachedUser(client, save.user);
        if (!q || refreshing(q)) {
            // nothing cached, or Jellyfin is getting it anew already
            return;
        }
        var answer = q.state.dataUpdatedAt;
        setTimeout(function () {
            judgePolicySave(client, save, answer);
        }, POLICY_JUDGE_AFTER);
    }

    function judgePolicySave(client, save, answer) {
        var q = cachedUser(client, save.user), tab = save.tab;
        if (!q) {
            return;
        }
        if (refreshing(q) || q.state.dataUpdatedAt !== answer) {
            if (tab) {
                evidence('user-policy', 'clean', 'Jellyfin refreshed the user after a save on the ' + tab + ' tab');
            }
            return;
        }
        if (!bug('user-policy', 'a policy save' + (tab ? ' on the ' + tab + ' tab' : '') + ' left the user cached as before it')) {
            return;
        }
        try {
            ignoreFailure(ownInvalidate(client, { queryKey: q.queryKey, exact: true }));
        } catch (e) {
            hookFailed('the user\'s policy', e); // cached as before
            return;
        }
        applied('user-policy', (tab ? tab + ' tab saved' : 'a policy saved') + ': the user loaded again, so saving Profile won\'t undo it');
    }

    // Policy saves come from jellyfin-web's API client (fetch: 12.4's Access and Parental Control tabs) and from its SDK
    // (XMLHttpRequest: Profile, and the other tabs on master).
    FIXES['user-policy'] = function () {
        withQueryClient(function (client) {
            onResponse(policySave, function (save, status) {
                if (status >= 200 && status < 300) {
                    policySaved(client, save);
                }
            });
        });
    };

    // ================================================================== fix: dashboard-live: jellyfin-web #7561
    //
    // Dashboard, left open (an admin's spare screen): since 10.11 its Activity list never changes, and under Devices a
    // session that ended (its page or app closed, a sign-out) or went quiet keeps its card, as if still playing, its
    // time frozen, until the page is reloaded or left and opened again. The Devices widget (DevicesWidget.tsx,
    // useLiveSessions.ts) fetches ['Sessions', { activeWithinSeconds: 960 }] once, then hears each Sessions message
    // (api.subscribe, the SDK's socket; the server sends every session it has at each session event, unforced ones at
    // most once a second) and merges the sessions jellyfin-web's own filter keeps (filterSessions.ts: active within
    // 95 s, playing or signed in) into the cached list by DeviceId: replaced or added, never taken away, and two
    // sessions sharing a device id end up as one. The home's Activity and Alerts lists (useLogEntries,
    // ['ActivityLogEntries', params]) are fetched as the page mounts and again only when the window gets the focus back
    // (staleTime 0, refetchOnMount false): nothing asks for the server's ActivityLogEntry messages, which jellyfin-web
    // followed up to 10.10 (activitylog.js).
    // Here each handler jellyfin-web subscribes to Sessions with through the SDK's Api (its prototype's subscribe,
    // wrapped once ApiClient is set: apiClient.subscribe is a copy bound before then, which the widget doesn't use) runs
    // as it is, on the dashboard with its writes to the cache noted (setQueryData). One that wrote a Devices list on
    // screen (a watched ['Sessions', ...] query) is run again, dry: the cache answers that it holds no Devices list
    // (getQueryData), and the handler's writes are caught, not made. updateSessions then gives the message's sessions
    // that jellyfin-web's own filter keeps, unmerged, so the window and the rule stay jellyfin-web's. A list holding
    // anything but those sessions is set to them, the cards it had first in their order (by session Id), then new ones
    // in the server's; an empty list clears it. The list fetched as the page opened stays as it is until a message
    // comes. And while the dashboard home shows its Activity lists (watched, one answered: the server gives the activity
    // log to admins only), the server's ActivityLogEntry messages are asked for (apiClient.subscribe, which sends
    // ActivityLogEntryStart, as 10.10 did; leaving the lists stops them, unless something of jellyfin-web's wants them
    // too), and a second after a message (the entries of that second together) the lists on screen are fetched again
    // (the client's own invalidateQueries, those queries only).
    // Checking: a Sessions message is the situation when the list jellyfin-web had held a card the message's kept
    // sessions don't include, or two of those sessions share a device id: jellyfin-web leaving exactly those sessions is
    // a clean pass, anything else the bug (and the list is set, as the fix always does). An ActivityLogEntry message:
    // Jellyfin starting a fetch of an Activity list on screen within the second is a clean pass; none, the bug (and they
    // are fetched, as the fix always does). Watching (off): the messages are heard all the same, the bug is reported and
    // repaired, and the fix is on from then on.
    var ACTIVITY_JUDGE_AFTER = 1000; // after an ActivityLogEntry message: Jellyfin's time to fetch the lists anew
    var liveClient = null; // jellyfin-web's query cache, once found
    var activityStop = null, activityLook = null, activityJudge = null; // the messages' unsubscribe; a look due; a judgement due
    var fetchesNow = null; // the Activity lists whose fetch started in this task, once a fetch (null: none yet)
    var pageShows = 0; // the page shown again (visibilitychange), when TanStack fetches the lists shown again itself

    // ------------------------------------------------------------------ dashboard-live: the Devices list

    // The dashboard's pages (#/dashboard...), or its home alone.
    function dashboardShown(home) {
        var route = routeOf(window.location.hash);
        return home ? /^\/dashboard\/?$/.test(route) : /^\/dashboard(\/|$)/.test(route);
    }

    function sessionsKey(key) {
        return Array.isArray(key) && key[0] === 'Sessions';
    }

    // The Devices list on screen under a key jellyfin-web writes (a watched query with a list cached) and the cards it
    // holds, or null.
    function shownSessions(client, key) {
        try {
            var q = cachedQuery(client.getQueryCache(), undefined, key);
            return q && watched(q) && Array.isArray(q.state.data) ? { query: q, cards: q.state.data } : null;
        } catch (e) {
            return null;
        }
    }

    // A Devices list jellyfin-web has written from a Sessions message: q, its query; before, the cards it had; kept, the
    // message's sessions jellyfin-web's filter keeps. Each card should be one of those sessions (by session Id), once.
    function sessionsWritten(client, q, before, kept) {
        var cards = q.state.data, ids = Object.create(null), devices = Object.create(null), shared = false;
        if (!Array.isArray(cards)) {
            return;
        }
        kept.forEach(function (s) {
            ids[s.Id] = s;
            shared = shared || devices[s.DeviceId] === true; // (or both without one)
            devices[s.DeviceId] = true;
        });
        var stray = function (c) {
            return !(c && ids[c.Id]);
        };
        // A card or session that is one of them, and the first with its Id (seen: the Ids met so far).
        var first = function (seen) {
            return function (c) {
                if (stray(c) || seen[c.Id]) {
                    return false;
                }
                seen[c.Id] = true;
                return true;
            };
        };
        if (cards.length === kept.length && cards.every(first(Object.create(null)))) {
            // jellyfin-web's merge by DeviceId had something to get wrong: two sessions on one device id, or a card for
            // a session the message's don't include.
            if (shared || before.some(stray)) {
                evidence('dashboard-live', 'clean', 'jellyfin-web\'s Devices list followed the server\'s sessions');
            }
            return;
        }
        var gone = cards.filter(stray).length;
        var what = gone ? gone + ' card' + (gone > 1 ? 's' : '') + ' of sessions that ended or went quiet' : 'sessions sharing a device id as one card';
        if (!bug('dashboard-live', 'a Sessions message left ' + what + ' under Devices')) {
            return;
        }
        // The sessions, those with a card first in the cards' order, then the others in the server's.
        client.setQueryData(q.queryKey, before.concat(kept).filter(first(Object.create(null))).map(function (c) { return ids[c.Id]; }));
        applied('dashboard-live', 'Devices: ' + (gone ? 'took off ' + what : 'showed ' + what.replace(' as one card', ' apart')));
    }

    // A Sessions handler's run (run) on the dashboard: as it is, each write to a Devices list noted (the list on screen,
    // or null). One that wrote a list on screen is run again dry: no Devices list cached (getQueryData) and its writes
    // caught, not made (setQueryData; an updater is given no list, as setQueryData would then). useLiveSessions'
    // updateSessions, with no list to merge into, then gives the sessions filterSessions keeps, to look at each list by.
    function sessionsHeard(client, run) {
        var lists = [], kept = [];
        var result = whileSwapped(client, 'setQueryData', function (set) {
            return function (key) {
                if (sessionsKey(key)) {
                    lists.push(shownSessions(client, key));
                }
                return set.apply(this, arguments);
            };
        }, run);
        if (!lists.some(Boolean)) {
            return result;
        }
        try { // jellyfin-web's run, run again dry by the fix, is a step the fix takes: failing, listed
            whileSwapped(client, 'getQueryData', function (get) {
                return function (key) {
                    return sessionsKey(key) ? undefined : get.apply(this, arguments);
                };
            }, function () {
                whileSwapped(client, 'setQueryData', function () {
                    return function (key, data) {
                        if (sessionsKey(key)) {
                            kept.push(typeof data === 'function' ? data(undefined) : data);
                        }
                    };
                }, run);
            });
            if (kept.length === lists.length) { // the same writes as the run's, in the same order
                lists.forEach(function (b, i) {
                    if (b && Array.isArray(kept[i])) {
                        sessionsWritten(client, b.query, b.cards, kept[i]);
                    }
                });
            }
        } catch (e) {
            hookFailed('a Sessions message', e); // the lists as jellyfin-web left them
        }
        return result;
    }

    // jellyfin-web's Sessions handlers given to the SDK's Api (useLiveSessions' api.subscribe), each wrapped as it
    // subscribes, and run through sessionsHeard on the dashboard. Whether the Api was found.
    function hookSessionMessages(apiClient) {
        var sdk = apiClient && apiClient._sdk, proto = sdk && typeof sdk === 'object' ? Object.getPrototypeOf(sdk) : null;
        var subscribe = proto && proto.subscribe;
        if (typeof subscribe !== 'function') {
            return false;
        }
        if (!subscribe.__wcfSessions) {
            proto.subscribe = keepMarks(function (types, onMessage) {
                var args = arguments;
                if (Array.isArray(types) && types.indexOf('Sessions') >= 0 && typeof onMessage === 'function') {
                    args = Array.prototype.slice.call(arguments);
                    args[1] = function (msg) {
                        var self = this, call = arguments, client = liveClient;
                        var run = function () {
                            return onMessage.apply(self, call);
                        };
                        return client && msg && msg.MessageType === 'Sessions' && dashboardShown(false) ? sessionsHeard(client, run) : run();
                    };
                }
                return subscribe.apply(this, args);
            }, subscribe);
            proto.subscribe.__wcfSessions = true;
            W.found.sessionMessages = true;
        }
        return true;
    }

    // ------------------------------------------------------------------ dashboard-live: the Activity and Alerts lists

    // The dashboard home's Activity and Alerts lists on screen: watched ['ActivityLogEntries', ...] queries.
    function shownActivity(client) {
        if (!dashboardShown(true)) {
            return [];
        }
        try {
            return client.getQueryCache().findAll({ queryKey: ['ActivityLogEntries'] }).filter(watched);
        } catch (e) {
            return [];
        }
    }

    // The server's ActivityLogEntry messages asked for while the home shows an Activity list the server answered, and
    // stopped once it shows none. Looked at a moment after each change of an Activity list (followActivity).
    function followActivity(client) {
        var shown = shownActivity(client), apiClient = window.ApiClient;
        if (!shown.length) {
            var stop = activityStop;
            activityStop = null;
            if (stop) {
                try {
                    stop(); // ActivityLogEntryStop, if nothing else subscribed to them
                } catch (e) { /* the socket gone already */ }
            }
            return;
        }
        if (activityStop || !apiClient || typeof apiClient.subscribe !== 'function' || !shown.some(function (q) { return q.state.status === 'success'; })) {
            return;
        }
        try {
            var unsubscribe = apiClient.subscribe(['ActivityLogEntry'], function () { activityHeard(client); });
            activityStop = typeof unsubscribe === 'function' ? unsubscribe : noop;
        } catch (e) { /* no messages: nothing judged */ }
    }

    function lookAtActivity(client) {
        if (!activityLook) {
            activityLook = setTimeout(function () {
                activityLook = null;
                followActivity(client);
            }, 0);
        }
    }

    // A fetch of an Activity list starting (Jellyfin's or the fix's): counted (q.__wcfFetches), and noted for the rest
    // of this task, which runs the other handlers of the same message: a handler of Jellyfin's ahead of this fix's starts
    // its fetch before the fix hears the message.
    function activityFetchStarted(q) {
        q.__wcfFetches = (q.__wcfFetches || 0) + 1;
        if (!fetchesNow) {
            fetchesNow = [];
            Promise.resolve().then(function () { fetchesNow = null; });
        }
        fetchesNow.push(q);
    }

    // An ActivityLogEntry message: the Activity lists on screen, and the fetches Jellyfin had started of each before
    // the message, judged ACTIVITY_JUDGE_AFTER on (a message during that wait is judged with it); not where the page
    // was shown again meanwhile (refetchOnWindowFocus fetches them, whatever the message).
    function activityHeard(client) {
        var shown = activityJudge ? [] : shownActivity(client);
        if (!shown.length) {
            return;
        }
        var fetches = shown.map(function (q) {
            return (q.__wcfFetches || 0) - (fetchesNow ? fetchesNow.filter(function (f) { return f === q; }).length : 0);
        });
        var shows = pageShows;
        activityJudge = setTimeout(function () {
            activityJudge = null;
            if (shows === pageShows) {
                judgeActivity(client, shown, fetches);
            }
        }, ACTIVITY_JUDGE_AFTER);
    }

    function judgeActivity(client, shown, fetches) {
        var cache = client.getQueryCache(), still = dashboardShown(true) ? shown.filter(function (q) {
            return cachedNow(cache, q) === q && watched(q);
        }) : [];
        if (!still.length) {
            return; // the lists left (another page, signed out): nothing to tell
        }
        if (shown.some(function (q, i) { return (q.__wcfFetches || 0) > fetches[i]; })) {
            evidence('dashboard-live', 'clean', 'Jellyfin fetched the dashboard\'s Activity again after a new entry');
            return;
        }
        if (!bug('dashboard-live', 'a new activity entry left the dashboard\'s Activity as it was')) {
            return;
        }
        try {
            ignoreFailure(ownInvalidate(client, { queryKey: ['ActivityLogEntries'], predicate: function (q) { return still.indexOf(q) >= 0; } }));
        } catch (e) {
            hookFailed('the dashboard\'s Activity', e); // as Jellyfin left it
            return;
        }
        applied('dashboard-live', 'Activity: fetched again after a new entry');
    }

    // ------------------------------------------------------------------ dashboard-live: the hooks

    // The query cache, kept for the Devices lists; its events for an Activity list: each fetch started (the fix's own
    // too: a message's count before it is taken as the message comes), and the messages followed again a moment after
    // a list is watched, left, answered or removed.
    function hookLiveLists(client) {
        liveClient = client;
        onCacheEvent(client, function (event) {
            var q = event.query, key = q && q.queryKey, action = event.type === 'updated' ? event.action : null;
            if (!Array.isArray(key) || key[0] !== 'ActivityLogEntries') {
                return;
            }
            if (action && action.type === 'fetch') {
                activityFetchStarted(q);
            }
            if (/^observer(Added|Removed)$|^removed$/.test(event.type) || (action && action.type === 'success')) {
                lookAtActivity(client);
            }
        });
        onVisible(function () {
            pageShows++;
        });
        lookAtActivity(client); // lists shown before the cache was found
    }

    // The Devices list's handler is wrapped once jellyfin-web sets ApiClient (its SDK Api made just before; looked for
    // again a moment later otherwise), long before the dashboard subscribes.
    FIXES['dashboard-live'] = function () {
        whenSet('ApiClient', function (apiClient) {
            if (!hookSessionMessages(apiClient)) {
                setTimeout(function () { hookSessionMessages(window.ApiClient); }, 0);
            }
        });
        withQueryClient(hookLiveLists);
    };

    // ================================================================== fix: library-options: jellyfin-web #8955
    //
    // Dashboard › Libraries › a library's Manage library: OK pressed before the editor has put the library's saved
    // settings into the form saves the half-built form over them: the metadata language and country, the refresh
    // interval, the metadata savers and the rest the form holds are wiped. The editor (libraryoptionseditor.js v12.4
    // 493-509, embed) puts the saved options in only once the cultures, the countries and Libraries/AvailableOptions have
    // come back (never, if one of the first two fails), while OK (mediaLibraryEditor.js v12.4 43-45, onEditLibrary,
    // bound at 203) works the whole time and sends what the form holds, merged over the saved options. Seen with no
    // plugin on 12.4 with those requests held 4 s. Reported as jellyfin-web #8955.
    // Here OK in that dialog does nothing while the editor's form is still loading, and a note beside it says why. The
    // form is loaded once the options element has availableOptions (set as AvailableOptions comes back,
    // populateMetadataSettings 400, with the saved options going in further down the same chain of promises, 509, before
    // any click can come: the only sign of that outside the editor's module) or, for a Jellyfin that no longer sets it,
    // visibly so (the languages and countries listed, the metadata fetchers rendered). That fallback can't see a library
    // whose types have no metadata fetchers (Photos, Home videos: renderMetadataFetchers, 165-185, leaves the list empty
    // and hidden), so on such a Jellyfin OK would stay dead there until a release with FixedIn. A Manage library without
    // that form (language and country lists, metadata fetchers) is a Jellyfin this doesn't know: OK is left alone.
    // A form that never loads (a request failed) keeps OK doing nothing: Cancel is the way out, which loses nothing. The
    // fix never presses OK itself: the saved options coming in reset the fields the user may have changed meanwhile
    // (setLibraryOptions, 773-818), so they see the loaded form and press again. The Add library dialog (no saved
    // options) is left alone.
    // Not checked: an early OK shows only that the situation came up, not what Jellyfin would do with it. A plugin
    // release that knows the Jellyfin version with the fix (FixedIn) retires it.

    // Whether Manage library's form is one this knows and still loading (the library's saved options not in yet).
    function libraryFormLoading(dlg) {
        var el = dlg.querySelector('.libraryOptions');
        var language = el && el.querySelector('#selectLanguage'), country = el && el.querySelector('#selectCountry');
        var fetchers = el && el.querySelector('.metadataFetchers');
        if (!language || !country || !fetchers || el.availableOptions) {
            return false;
        }
        return language.options.length < 2 || country.options.length < 2 || !fetchers.children.length;
    }

    function libraryOkClicked(e) {
        var button = e.target && e.target.closest ? e.target.closest('.dlg-libraryeditor .btnSubmit') : null;
        var dlg = button && button.closest('.dlg-libraryeditor');
        if (!dlg || !libraryFormLoading(dlg)) {
            return;
        }
        if (!dlg.querySelector('.wcfLibraryOptionsWait')) {
            var note = document.createElement('div');
            note.className = 'fieldDescription wcfLibraryOptionsWait';
            note.textContent = 'This library\'s settings are still loading: OK would wipe them. Press OK again once they show.';
            button.parentNode.insertBefore(note, button);
            applied('library-options', 'dropped an OK in Manage library pressed before the library\'s saved settings were in the form, which would have wiped them');
        }
        e.preventDefault();
        e.stopImmediatePropagation();
    }

    FIXES['library-options'] = function () {
        document.addEventListener('click', libraryOkClicked, true);
    };

    // ================================================================== fix: home-rows: jellyfin-web #8498, #8543
    //
    // Jellyfin 12.x loads the home screen's Continue Watching, Next Up and Recently Added through its query cache
    // (queryClient.fetchQuery in 12.4, queryClient.query on master since jellyfin-web #8862, TanStack Query's newer name,
    // which doesn't go through fetchQuery; the useQuery hooks for them, useResumeItems and the like, aren't used yet;
    // keys ['User', id, 'ResumeItems' | 'NextUp' | 'LatestMedia', ...]), which counts an answer as fresh for a minute
    // (staleTime) and keeps it across reloads: saved to IndexedDB, and restored as the page loads (the persister's
    // hydrate builds each saved query with its answer and the time it came, dataUpdatedAt). A watch-status change
    // (UserDataChanged, or marking something played here) marks only ['User', id, 'Items'] stale, so for up to a
    // minute, even after a refresh, a finished episode stays in Continue Watching and a watched one in Recently
    // Added. Here, when Jellyfin marks ['User', id, 'Items'] stale (its invalidateQueries, wrapped), that user's cached
    // home rows are marked stale with it, so the home screen fetches them anew the next time it loads them. And each
    // row restored with an answer from before the page loaded (or stamped later than now: the device's clock set back
    // since) is marked stale as it is restored (Query.invalidate: nothing is fetched then), heard on the query cache's
    // own events: 'added' as hydrate builds it, or 'updated' with setState where a useQuery built it first, and looked
    // for once when the cache is found. That answer may predate a change no handler was there to hear. Marked stale, a
    // row is fetched anew however Jellyfin loads it (fetchQuery, query, a useQuery mounting), unless its staleTime is
    // 'static'. Otherwise the rows keep Jellyfin's cache. It counts as stepping in when the answer Jellyfin would still
    // have shown (younger than the row's staleTime as its fetch begins) turns out out of date as the fetch ends.
    // Checking: a watch-status change after which Jellyfin leaves the rows' cached answers valid is the bug, and so is
    // a restored answer it would have shown that turns out out of date (with no UserDataChanged message heard in
    // between, which could be what changed it); Jellyfin marking the rows stale itself, or fetching them with a
    // staleTime of its own (the query's options as its fetch begins, unlike the client's defaults), is a clean pass.
    // A watch-status change is a UserDataChanged message (heard on jellyfin-web's own websocket subscription,
    // apiClient.subscribe) that changes an item's Played or PlaybackPositionTicks from what was last heard or cached: a
    // favourite (whose button marks ['User', id, 'Items'] stale itself, and whose message changes neither) isn't one.
    // Jellyfin gets 1.5 s from the message; only rows it would still have served as they were just before count (an
    // answer younger than its staleTime for the whole wait, not marked stale: the image editor and the home screen
    // settings mark every query stale, which says nothing about watch-status changes), and still in the cache once
    // judged (signing out or a language change clears it). Checking still marks the rows stale as when on, once
    // judged, or at once for any other ['User', id, 'Items'] mark. Watching (off): the cache runs as Jellyfin has it
    // until the watch-status bug is seen.
    var HOME_ROWS = { ResumeItems: 'Continue Watching', NextUp: 'Next Up', LatestMedia: 'Recently Added' };
    var watchStates = {}; // item id -> { state, at }: its watch state as last heard in a UserDataChanged message
    var judging = false; // a watch-status change is being judged

    // ------------------------------------------------------------------ home-rows: rows marked stale and their fetches

    function homeRowOf(key) {
        return Array.isArray(key) && key[0] === 'User' && Object.prototype.hasOwnProperty.call(HOME_ROWS, key[2]) ? key[2] : null;
    }

    // What a row shows: its items and their watch state.
    function rowSignature(data) {
        var items = Array.isArray(data) ? data : (data && Array.isArray(data.Items) ? data.Items : []);
        return items.map(function (i) {
            return (i && i.Id) + ':' + watchStateOf(i && i.UserData);
        }).join(',');
    }

    // How long Jellyfin counts a row's answer fresh: the staleTime in the query's options (the client's defaults under
    // the row's own, as the query has them once fetched or watched), worked out where it is a function. Options
    // without one (neither the client nor the row sets it): TanStack Query's own default, 0, stale at once.
    function staleTimeOf(q) {
        if (!q.options) {
            return JELLYFIN_STALE_TIME;
        }
        var t = staleTimeIn(q.options, q);
        return t === undefined || t === null ? 0 : t;
    }

    // Whether Jellyfin would still serve the row's answer as it is at the time at ('static': it never goes stale).
    function servedAt(q, at) {
        var t = staleTimeOf(q);
        return t === 'static' || q.state.dataUpdatedAt + t > at;
    }

    // Whether Jellyfin fetches the row with a staleTime of its own, not the client's default.
    function ownStaleTime(client, q) {
        var t = q.options ? q.options.staleTime : undefined;
        return t !== undefined && t !== defaultStaleTime(client);
    }

    // Notes what a row showed as this fix marks it stale, for its next fetch: q.__wcfMark = { showed, restored (an
    // answer saved before the page loaded), served (set as the fetch begins: rowFetching) }, until the fetch ends
    // (rowFetched). A row with a mark is one this fix marked stale and Jellyfin hasn't fetched since.
    function noteShown(q, restored) {
        q.__wcfMark = { showed: rowSignature(q.state.data), restored: restored, served: false };
    }

    // The user's home rows that have an answer cached, and of those the ones Jellyfin left valid (still valid, or
    // marked stale by this fix and not fetched since); null when none is cached.
    function validHomeRows(client, userId) {
        var rows = homeRowsOf(client, userId);
        return rows.length ? rows.filter(function (q) { return !q.state.isInvalidated || q.__wcfMark; }) : null;
    }

    // Marks rows stale (the client's own invalidateQueries, which no fix hears), noting what each showed for the fetch
    // that follows. One call for them all, under the user's key and picking exactly those rows: the query cache is gone
    // through once to mark them and once to refetch, not twice per row.
    function staleHomeRows(client, userId, rows) {
        var marking = rows.filter(function (q) {
            return !q.__wcfMark; // the others: marked already, not fetched since
        });
        if (!marking.length) {
            return;
        }
        marking.forEach(function (q) {
            noteShown(q, false);
        });
        try {
            ignoreFailure(ownInvalidate(client, { queryKey: ['User', userId], predicate: function (q) { return marking.indexOf(q) >= 0; } }));
        } catch (e) {
            marking.forEach(function (q) {
                q.__wcfMark = null; // not marked stale after all: judged again at the next look
            });
            hookFailed('the home rows', e); // they keep their answers
        }
    }

    // A row restored with an answer saved before the page loaded, which Jellyfin would serve as it is (a success not
    // marked stale, not being fetched anew), is marked stale for its next load. Restored before the page loaded means
    // its own answer: one fetched since is newer than the page, and hydrate gives a cached query a saved answer only
    // where it has none newer. So is one stamped later than now: saved before the device's clock was set back, which
    // Jellyfin would count fresh until the clock catches up (no answer fetched since can be).
    function staleRestored(q) {
        var st = q.state;
        if (q.__wcfMark || !st || st.status !== 'success' || refreshing(q) || typeof q.invalidate !== 'function') {
            return;
        }
        if (!(st.dataUpdatedAt < PAGE_LOADED || st.dataUpdatedAt > Date.now())) {
            return;
        }
        q.invalidate();
        noteShown(q, true);
    }

    // A row's fetch begins, its options set as Jellyfin asks: a staleTime of Jellyfin's own is a clean pass; for a row
    // this fix marked stale, whether Jellyfin would have shown the answer it had instead.
    function rowFetching(client, q) {
        if (ownStaleTime(client, q)) {
            evidence('home-rows', 'clean', 'Jellyfin sets how long ' + HOME_ROWS[q.queryKey[2]] + ' stays fresh');
        }
        if (q.__wcfMark) {
            q.__wcfMark.served = servedAt(q, Date.now());
        }
    }

    // A row's fetch ended. For a row this fix marked stale whose answer Jellyfin would have shown, an answer that shows
    // something else is the fix stepping in, and for a restored one the bug too, unless a watch-status change came in
    // between (userDataChanged): then the answer may have been right as it was restored. Failed: Jellyfin shows its
    // own error.
    function rowFetched(q, succeeded) {
        var mark = q.__wcfMark;
        if (!mark) {
            return;
        }
        q.__wcfMark = null;
        if (!succeeded || !mark.served || rowSignature(q.state.data) === mark.showed) {
            return;
        }
        var row = HOME_ROWS[q.queryKey[2]];
        if (mark.restored) {
            evidence('home-rows', 'bug', row + ': the answer saved before the page loaded was out of date');
        }
        applied('home-rows', row + ': the cached row was out of date');
    }

    // The query cache's events for a home row: one restored marked stale (repairing), and each fetch looked at (a
    // success that is the fetch's, not setQueryData's).
    function rowEvent(client, event) {
        var q = event && event.query;
        if (!q || !q.state || !homeRowOf(q.queryKey)) {
            return; // every other query's events: nothing more looked at
        }
        var action = event.type === 'updated' ? event.action : null;
        if (event.type === 'added' || (action && action.type === 'setState')) {
            if (repairing('home-rows')) {
                staleRestored(q);
            }
        } else if (action && action.type === 'fetch') {
            hearUserData(window.ApiClient); // checking or watching: the messages of the server whose home this is
            rowFetching(client, q);
        } else if (action && (action.type === 'error' || (action.type === 'success' && !action.manual))) {
            rowFetched(q, action.type === 'success');
        }
    }

    // ------------------------------------------------------------------ home-rows: watch-status changes

    // Every home row with an answer cached (of one user, given their id).
    function homeRowsOf(client, userId) {
        return userQueries(client, userId, homeRowOf);
    }

    function watchStateOf(userData) {
        return (userData && userData.Played ? 1 : 0) + ':' + ((userData && userData.PlaybackPositionTicks) || 0);
    }

    // userQueries' test for every query.
    function anyKey() {
        return true;
    }

    // Each wanted item's watch state in the freshest of the user's cached answers that has it: id -> { state, at }.
    // wanted: keyed by their ids. The cache is gone through once for them all (marking a series played names every
    // episode).
    function cachedWatchStates(client, userId, wanted) {
        var found = {};
        userQueries(client, userId, anyKey).forEach(function (q) {
            var data = q.state.data, at = q.state.dataUpdatedAt;
            var items = !data ? [] : Array.isArray(data) ? data : (Array.isArray(data.Items) ? data.Items : [data]);
            for (var i = 0; i < items.length; i++) {
                var item = items[i], id = item && item.UserData && item.Id ? idOf(item.Id) : '';
                if (id && wanted[id] && !(found[id] && found[id].at >= at)) {
                    found[id] = { state: watchStateOf(item.UserData), at: at };
                }
            }
        });
        return found;
    }

    // Whether a UserDataChanged message (list; byId, the items it names) changes an item's watch state from what was
    // last heard or cached (an item known to neither tells nothing); what it says is remembered for the next one.
    function changesWatchState(client, userId, list, byId, now) {
        var changed = false, cachedStates = cachedWatchStates(client, userId, byId);
        list.forEach(function (u) {
            if (!u || !u.ItemId) {
                return;
            }
            var id = idOf(u.ItemId), heard = watchStates[id], cached = cachedStates[id];
            var before = heard && (!cached || heard.at >= cached.at) ? heard : cached;
            if (before && before.state !== watchStateOf(u)) {
                changed = true;
            }
            watchStates[id] = { state: watchStateOf(u), at: now };
        });
        return changed;
    }

    // The user's rows as Jellyfin's cache had them just before a watch-status change: answers it would still serve as
    // they are by the judgement (younger than their staleTime until then), not marked stale, or marked stale by a call
    // of Jellyfin's within the last second (the message's own handlers may have run before this one). Rows marked
    // stale here, or by anything else before, tell nothing.
    function rowsBefore(client, userId, at) {
        return homeRowsOf(client, userId).filter(function (q) {
            if (q.__wcfMark || !servedAt(q, at + USER_DATA_JUDGE_AFTER)) {
                return false;
            }
            return !q.state.isInvalidated || (q.__wcfStaleAt !== undefined && at - q.__wcfStaleAt <= 1000);
        });
    }

    // Checking or watching: a UserDataChanged message (onUserDataChanged) was heard. A watch-status change is judged
    // USER_DATA_JUDGE_AFTER on, one at a time.
    function userDataChanged(client, userId, list, byId) {
        var now = Date.now();
        if (fixing('home-rows')) {
            return;
        }
        // The user's rows restored and not fetched since: what their next fetch brings may be this change, made after
        // the page loaded, so it no longer tells whether the saved answer was out of date (rowFetched).
        homeRowsOf(client, userId).forEach(function (q) {
            if (q.__wcfMark) {
                q.__wcfMark.restored = false;
            }
        });
        if (!changesWatchState(client, userId, list, byId, now) || judging) {
            return;
        }
        var rows = rowsBefore(client, userId, now);
        if (!rows.length) {
            return;
        }
        var answers = rows.map(function (q) { return q.state.dataUpdatedAt; }); // the answers they had then
        judging = true;
        setTimeout(function () {
            judging = false;
            judgeHomeRows(client, rows, answers);
        }, USER_DATA_JUDGE_AFTER);
    }

    // Did Jellyfin leave the rows' answers valid? Marked stale (not here) or fetched anew since is Jellyfin handling it;
    // still the same answer, not marked stale, is the bug. (Restored rows this fix marked stale aren't among them: they
    // were marked stale as they were restored.) A row no longer in the cache (signing out, a language change: the
    // cache cleared) tells nothing: its query, gone, keeps the answer it had.
    function judgeHomeRows(client, rows, answers) {
        var cache = client.getQueryCache(), judged = [], kept = [];
        rows.forEach(function (q, i) {
            if (cachedNow(cache, q) !== q) {
                return;
            }
            judged.push(q);
            if (q.__wcfMark || (!q.state.isInvalidated && q.state.dataUpdatedAt === answers[i])) {
                kept.push(q);
            }
        });
        if (!judged.length) {
            return;
        }
        if (!kept.length) {
            evidence('home-rows', 'clean', 'Jellyfin marked the home rows stale after a watch-status change');
            return;
        }
        var names = kept.map(function (q) { return HOME_ROWS[q.queryKey[2]]; }).join(', ');
        if (bug('home-rows', 'a watch-status change left ' + names + ' cached')) {
            staleHomeRows(client, kept[0].queryKey[1], kept);
        }
    }

    // ------------------------------------------------------------------ home-rows: the hooks

    function hookHomeRows(client) {
        onCacheEvent(client, function (event) {
            rowEvent(client, event);
        });
        if (repairing('home-rows')) {
            try {
                homeRowsOf(client).forEach(function (q) { // restored before the cache was found; one failing, the rest
                    attempt('the home rows', staleRestored, [q]);
                });
            } catch (e) {
                hookFailed('the home rows', e); // they keep their answers
            }
        }
        onInvalidate(client, function (filters) {
            // Checking or watching: when Jellyfin marked each row stale (rowsBefore).
            var valid = fixing('home-rows') ? [] : homeRowsOf(client).filter(function (q) { return !q.state.isInvalidated; });
            return function () {
                var now = Date.now();
                valid.forEach(function (q) {
                    if (q.state.isInvalidated) {
                        q.__wcfStaleAt = now;
                    }
                });
                var key = filters && filters.queryKey;
                if (Array.isArray(key) && key.length === 3 && key[0] === 'User' && key[2] === 'Items') {
                    var userId = key[1];
                    var stale = function () {
                        var rows = validHomeRows(client, userId);
                        if (rows) {
                            staleHomeRows(client, userId, rows);
                        }
                    };
                    if (fixing('home-rows')) {
                        stale();
                    } else if (repairing('home-rows')) {
                        // Checking: as when on, unless this is a watch-status change being judged (heard in the same
                        // message, before or after this): the judgement marks them if Jellyfin didn't.
                        setTimeout(function () {
                            if (!judging) {
                                stale();
                            }
                        }, 0);
                    }
                }
            };
        });
        if (!fixing('home-rows')) {
            onUserDataChanged(function (userId, list, byId) {
                userDataChanged(client, userId, list, byId);
            });
        }
    }

    FIXES['home-rows'] = function () {
        withQueryClient(hookHomeRows);
    };

    // ================================================================== fix: list-pick: jellyfin-web #8419, #5374
    //
    // A row picked in a list of songs or episodes (an album's page, a library's Songs, Play all from here) is played as
    // playbackManager.play({ ids: <every row's id>, startIndex: <the picked row's place> }) (jellyfin-web v12.4
    // shortcuts.js 61-73, MoreCommandsButton.tsx 24-58). play fetches those items anew and starts the one at that place
    // (playbackmanager.js 2134-2158). So an item the server leaves out of its answer (deleted since, on this page or
    // elsewhere, the page keeping its row; a missing episode, ExcludeLocationTypes 154) shifts the place: the item after
    // the picked one plays. And it asks for 300 items at most (150): from the 301st row on nothing plays (2152 throws).
    // Seen live on 12.4. Here, for a pick past the 300th, play is handed the 300 ids around it; and the place is counted
    // again from the server's answers to play's own requests, before play goes on. Not by fetching the items first and
    // handing play those: what else steps into play (stale-player, DogEar) would hear of the pick a round trip late.
    // Left alone: a list played as items (a playlist, a list page: fetched anew before play), another device's player
    // and a SyncPlay group, whose queue the server puts together. Not checked: play handed the right place doesn't show
    // whether it still needs it.
    var LIST_ASKED = 300; // the items play asks the server for
    var LIST_BEFORE = 50; // for a pick past them, how many before it are asked for: what Previous goes back through

    // A play of a list's ids from a place past the first, in one of this device's players: its options, copied, with the
    // ids to ask for and the picked one's place among them; null for any other play.
    function pickedInList(pm, options) {
        var ids = options && options.ids, at = options && options.startIndex, player = currentPlayer(pm);
        if (!Array.isArray(ids) || options.items || !(at > 0 && at < ids.length) || pm.syncPlayEnabled || (player && !player.isLocalPlayer)) {
            return null;
        }
        // The first 300 for a pick among them, whichever it is: the same queue, which keeps Repeat (repeat-mode).
        var from = at < LIST_ASKED ? 0 : Math.min(at - LIST_BEFORE, ids.length - LIST_ASKED);
        return copyOf(options, { ids: ids.slice(from, from + LIST_ASKED), startIndex: at - from });
    }

    // Counts the picked item's place again: places, each answered item's place among the ids asked for, the order play
    // puts them in (sortItemsIfNeeded, 1843-1850).
    function countPlace(options, places) {
        if (places.indexOf(-1) >= 0) {
            return; // ids written another way than the server's: play leaves the items in the server's order
        }
        var at = options.startIndex, first = options.ids.indexOf(options.ids[at]); // an item listed twice is answered once
        var before = places.filter(function (p) { return p < first; }).length;
        // The picked item, or, gone itself, the next; with none asked for after it, the last.
        options.startIndex = Math.max(0, Math.min(before, places.length - 1));
        if (options.startIndex !== at) {
            applied('list-pick', 'started the item picked in a list ' + (at - options.startIndex) + ' places before its row\'s: the server answered fewer items');
        }
    }

    // ApiClient.getItems while play asks for the list's items (40 ids a request, getItems.ts 8, all made before the first
    // is answered): each answer noted, the place counted again with the last, before play hears of it.
    function noteAnswers(options, getItems) {
        var waiting = 0, places = [];
        var note = function (items) {
            items.forEach(function (item) {
                places.push(options.ids.indexOf(item.Id));
            });
            waiting--;
            if (!waiting) {
                countPlace(options, places);
            }
        };
        return function () {
            waiting++;
            return getItems.apply(this, arguments).then(function (result) {
                attempt('ApiClient.getItems', note, [result.Items]);
                return result;
            });
        };
    }

    function hookListPicks(pm) {
        chainMethod(pm, 'play', function (play) {
            return function (options) {
                var list = attempt('playbackManager.play', pickedInList, [pm, options]), api = window.ApiClient;
                if (!list || !api || typeof api.getItems !== 'function') {
                    return play.apply(this, arguments);
                }
                if (options.startIndex >= LIST_ASKED) {
                    applied('list-pick', 'started item ' + (options.startIndex + 1) + ' of a list of ' + options.ids.length);
                }
                return whileSwapped(api, 'getItems', function (getItems) {
                    return noteAnswers(list, getItems);
                }, play.bind(this, list)); // play makes its requests before it returns
            };
        }, '__wcfListPick');
    }

    FIXES['list-pick'] = function () {
        withPlaybackManager(hookListPicks);
    };

    // ================================================================== fix: shuffle-order: jellyfin-web #8617
    //
    // With a filter on (only unplayed movies, favourite songs), a library's Shuffle button calls
    // playbackManager.play({ items: <the items shown, in view order>, queryOptions: { SortBy: ['Random'], ... } })
    // without shuffle: true. For movies, episodes and songs play() takes the items as they come (the random sort only
    // applies when a folder's contents are fetched), so Shuffle plays the view top to bottom. Such a queue is shuffled
    // before it plays. Folders (series, albums) are left as they are. Play All in a view sorted by Random makes the same
    // call with the view's sort order as well (SortOrder, which Shuffle doesn't send): it plays the order shown, and is
    // left alone. Checking: Shuffle's call is the bug; a random-sorted play that also asks for shuffle is a clean pass.
    // Watching (off): the call goes through as it is, and is reported.
    function randomSort(q) {
        var by = q && (q.SortBy || q.sortBy);
        return (Array.isArray(by) ? by : [by]).some(function (x) { return String(x).toLowerCase() === 'random'; });
    }

    // Play All's call: it sends the view's sort order with its sort (ShuffleButton.tsx sends a sort only).
    function viewOrder(q) {
        return q.SortOrder !== undefined || q.sortOrder !== undefined;
    }

    function hookShuffle(pm) {
        chainMethod(pm, 'play', function (play) {
            return function (options) {
                var items = options && options.items;
                if (options && randomSort(options.queryOptions) && Array.isArray(items) && items.length > 1) {
                    if (options.shuffle) {
                        evidence('shuffle-order', 'clean', 'a random-sorted queue asked for shuffle');
                    } else if (!viewOrder(options.queryOptions) && items.every(function (i) { return i && !i.IsFolder; })) {
                        var what = items.length + ' items';
                        if (bug('shuffle-order', what + ' to play in view order')) {
                            var queue = items.slice();
                            for (var i = queue.length - 1; i > 0; i--) {
                                var j = Math.floor(Math.random() * (i + 1)), t = queue[i];
                                queue[i] = queue[j];
                                queue[j] = t;
                            }
                            var shuffled = copyOf(options, { items: queue, startIndex: 0 });
                            applied('shuffle-order', 'shuffled ' + what);
                            var args = Array.prototype.slice.call(arguments);
                            args[0] = shuffled;
                            return play.apply(this, args);
                        }
                    }
                }
                return play.apply(this, arguments);
            };
        }, '__wcfShuffle');
    }

    FIXES['shuffle-order'] = function () {
        withPlaybackManager(hookShuffle);
    };

    // ================================================================== fix: repeat-mode: jellyfin-web #6908, #8595
    //
    // Every playbackManager.play that puts a queue in place turns Repeat off: once the player's play has settled,
    // playWithIntros' callback hands the items to the queue's setPlaylist (jellyfin-web v12.4 playbackmanager.js 2370),
    // which sets RepeatNone (playqueuemanager.js 42). So with an album queued and Repeat all on, Play on one of its
    // tracks turns Repeat off, while picking the same track in the queue (setCurrentPlaylistItem) keeps it. The fix
    // steps into that setPlaylist: handed the very items already queued (each with its Id), in the same order, while one
    // of Jellyfin's players whose queue playbackManager runs is current (still the one that played the queue: the new
    // play's player becomes current just after, in onPlaybackStarted, line 3366) and the play started its item in one
    // too (not in another plugin's: DogEar's, for an audiobook's file in a playlist), it sets the mode the queue had
    // again, on the queue itself. The play's player is told by its stream (startsInJellyfins): playbackManager keeps
    // the stream it hands a player on the player (playerData is the player, lines 2163-2178; streamInfo set at 2768)
    // and marks it started only in onPlaybackStarted (3398), after the setPlaylist. playbackstart follows at once
    // (lines 2772-2773, 3390-3395), so the server and the playing bar hear the mode kept, and a change of Repeat while the play loaded is the mode kept. A play of other items starts with
    // Repeat off, as Jellyfin has it (#6908 and #8595 ask for the mode to stay there too: left to Jellyfin).
    // Checking: such a reset is the bug; such a setPlaylist that kept the mode, a clean pass. Watching (off): the bug
    // is reported, and the fix, back on, puts the mode back.

    // The mode to keep through the queue's setPlaylist(items): its own, unless RepeatNone, when items are its items in
    // the same order (with Ids: items without, such as trailers' URLs, can't be told apart) and the current player is
    // one of Jellyfin's that it plays for, as is the one the play starts in; else null.
    function repeatToKeep(pm, queue, items) {
        var mode = queue.getRepeatMode();
        if (mode === 'RepeatNone' || !Array.isArray(items) || !queuedPlayer(pm.getCurrentPlayer()) || !startsInJellyfins(pm, items)) {
            return null;
        }
        var list = queue.getPlaylist();
        if (!list.length || list.length !== items.length) {
            return null;
        }
        for (var i = 0; i < list.length; i++) {
            var id = idOf(list[i] && list[i].Id);
            if (!id || id !== idOf(items[i] && items[i].Id)) {
                return null;
            }
        }
        return mode;
    }

    // Whether the play now replacing the queue starts in one of Jellyfin's queued players. Its stream holds one of the
    // items handed to setPlaylist (an intro in front of them too: playWithIntros, playbackmanager.js 2362), or a copy of
    // the one it starts with for an item with versions (getItemOfMediaSource, 2988-3008), which keeps the playOptions
    // playWithIntros sets afresh on it (2353); a reload made while it opens holds the item the player plays (1763).
    // Every player holding such a stream, not yet started, must be one of Jellyfin's queued players, and there must be
    // one. A stream left over from another play holds other objects and says nothing of this one.
    function startsInJellyfins(pm, items) {
        var players = typeof pm.getPlayers === 'function' ? pm.getPlayers() : [];
        var its = players.filter(function (p) {
            var s = p && p.streamInfo, item = s && !s.started && s.item;
            return !!item && items.some(function (i) {
                return i === item || (!!i && !!item.playOptions && i.playOptions === item.playOptions);
            });
        });
        return its.length > 0 && its.every(queuedPlayer);
    }

    // After that setPlaylist: the mode it reset put back (the bug), or its keeping the mode noted (a clean pass).
    function keepRepeat(queue, mode) {
        var now = queue.getRepeatMode();
        if (now === mode) {
            evidence('repeat-mode', 'clean', 'the queued items played again kept ' + mode);
        } else if (now === 'RepeatNone' && bug('repeat-mode', 'the queued items played again turned ' + mode + ' off')) {
            queue.setRepeatMode(mode);
            applied('repeat-mode', 'put back ' + mode);
        }
    }

    function hookRepeat(pm) {
        var queue = pm._playQueueManager;
        if (!queue || ['getPlaylist', 'getRepeatMode', 'setRepeatMode'].some(function (m) { return typeof queue[m] !== 'function'; })) {
            return;
        }
        chainMethod(queue, 'setPlaylist', function (setPlaylist) {
            return function (items) {
                var mode = attempt('the queue\'s setPlaylist', repeatToKeep, [pm, queue, items]);
                var result = setPlaylist.apply(this, arguments);
                if (mode) {
                    attempt('the queue\'s setPlaylist', keepRepeat, [queue, mode]);
                }
                return result;
            };
        }, '__wcfRepeat');
    }

    FIXES['repeat-mode'] = function () {
        withPlaybackManager(hookRepeat);
    };

    // ================================================================== fix: library-flash: jellyfin-web #8489
    //
    // Entering a library (or another of its tabs), its items show for a moment in Name order with the default filters,
    // view mode and page (or with the settings of the library before), then jump to the sort and filters saved for it.
    // LibraryProvider keeps the view's settings with usehooks-ts' useLocalStorage, keyed by the view (libraryView's
    // localStorage name), which reads localStorage once in useState and again only in an effect when the key changes: the
    // provider stays mounted from page to page, so its first render after the key changed still has the settings of the
    // page before (from the home screen, 'movies - null': the defaults, by Name). That render asks the query cache for
    // the view's items with those settings (getOptimisticResult builds the query), and where they are cached (the library
    // was shown that way within the day: kept 24 h, across reloads) they show at once; the effect then reads the saved
    // settings and the page renders again with them. Here, as LibraryProvider renders another view (onLibraryRender:
    // its observer's getOptimisticResult, before the query is built) with the settings of the view shown until then and
    // not the ones saved for the new view (only where some are saved: with none, Jellyfin's defaults apply), the cached
    // query for them, where it has an answer, no observer and no fetch under way, is removed first: getOptimisticResult
    // builds it again empty, so that render shows Jellyfin's spinner, as on a first visit, and its fetch is cancelled as
    // the next render moves on (the query function takes the abort signal). Nothing else is dropped: an earlier sort or
    // page of a view, asked for as you choose it (saved first), is found cached as before.
    // Checking: a render into another view with those settings followed, within a second, by one with the saved ones is
    // the bug (the cached answer is removed as when on: it would show before the judgement); a render into another view
    // with its saved settings already, where the view before had others, a clean pass. A new observer (a reload, the
    // provider mounting again after the dashboard) reads the saved settings at once and tells nothing.
    // Watching (off): the cache is left as it is until that bug is seen.
    var FLASH_FOLLOWS = 1000; // the saved settings follow the first render's within a render or two

    // The settings saved for a view (its localStorage name), as useLocalStorage reads them; null for none, or unreadable
    // (Jellyfin's defaults apply then).
    function savedSettings(view) {
        try {
            var saved = JSON.parse(window.localStorage.getItem(view) || 'null');
            return saved && typeof saved === 'object' ? saved : null;
        } catch (e) {
            return null;
        }
    }

    // Whether two views' settings are alike: as JSON with their properties sorted (as the query cache hashes keys).
    function sameSettings(a, b) {
        var json = function (s) {
            return JSON.stringify(s, function (k, v) {
                return v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort().reduce(function (o, p) {
                    o[p] = v[p];
                    return o;
                }, {}) : v;
            });
        };
        return json(a) === json(b);
    }

    // LibraryProvider rendering another library view (onLibraryRender). Into another view with the settings of the view
    // before, not those saved for it (its first render after the key changed): the cached query for them dropped
    // (repairing), and noted; then within FLASH_FOLLOWS to that view's saved settings: the bug. Into another view with
    // its saved settings at once, where the view before had others: a clean pass.
    function libraryFlashRender(cache, view, beforeView, observer, options) {
        var noted = observer.__wcfFlash, into = !!beforeView && beforeView.view !== view.view;
        observer.__wcfFlash = null;
        var saved = view.type && (into || noted) ? savedSettings(view.view) : null;
        if (!saved) {
            return; // the observer found, off the library pages, another sort or page of the view, or nothing saved
        }
        if (!into) {
            if (noted.view === view.view && Date.now() - noted.at <= FLASH_FOLLOWS && sameSettings(view.settings, saved)) {
                bug('library-flash', view.type + ': entered with the settings of the page before, then with its saved ones');
            }
        } else if (sameSettings(view.settings, saved)) {
            if (!sameSettings(beforeView.settings, saved)) {
                evidence('library-flash', 'clean', view.type + ': entered with its saved settings at once');
            }
        } else if (sameSettings(view.settings, beforeView.settings)) {
            observer.__wcfFlash = { view: view.view, at: Date.now() };
            var query = repairing('library-flash') ? cachedQuery(cache, options.queryHash, options.queryKey) : null;
            if (query && query.state.data !== undefined && query.state.fetchStatus === 'idle' && query.getObserversCount() === 0) {
                cache.remove(query);
                applied('library-flash', view.type + ': dropped the items cached with the settings of the page before, which would have shown first');
            }
        }
    }

    FIXES['library-flash'] = function () {
        withQueryClient(function (client) {
            var cache = client.getQueryCache();
            onLibraryRender(client, function (view, beforeView, observer, options) {
                libraryFlashRender(cache, view, beforeView, observer, options);
            });
        });
    };

    // ================================================================== fix: back-place: jellyfin-android #2157
    //
    // Back puts you at the top of Home, and of any page Jellyfin has to build again, however far down you had scrolled.
    // Home and the libraries are React routes in the modern layout, built again on every visit (asyncRoutes/user.ts 5-14,
    // 19), and the older pages are kept three at a time (viewContainer.js 245). A page built again starts empty, and
    // libraryMenu.js 816-817 scrolls to the top every page whose pageshow doesn't say it was restored: a React page's
    // never does (Page.tsx 49), nor does an older page's built again (jellyfin-web v12.4). The browser puts a place back
    // once, as the page is first drawn, and Home is still empty then.
    // Here each history entry's place is kept as its own page scrolls, and as a link leaves it (by its key in the browser's
    // Navigation API: Chromium 102, Firefox 147, Safari 26.2; without it the fix does nothing), with its address, the
    // window's width, the tab open on the page and whether a list is past its first page of results. Back or Forward to
    // an entry left more than PLACE_NEAR down, at another address, makes a restore due: it takes the first pageshow at
    // that address and scrolls there once, as soon as the page can: in the first frame after it if the page is whole by
    // then, else once the page has stopped changing for PLACE_STILL. It gives up, with no late jump, at a touch, a click,
    // the wheel or a key, at any navigation, as the page is hidden, once the page was scrolled some other way, or after
    // PLACE_GIVE_UP. While a restore is due nothing is kept, so a second Back before the page loads loses no place. The
    // same address as now is a dialog closing or another plugin's screen: nothing to put back. In the TV layout the focus
    // scrolls the page: left alone, also when it is picked after a place was kept. So is Lyrics: it shows whatever song
    // plays by then, and goes to the line being sung by itself (lyrics.js 211-229, 73-77).
    // Checking: a page built again that couldn't reach its place in its first frame, judged once it is still (not in the
    // first frame: a Jellyfin that puts the place back may do so a frame later): there by itself is a clean pass; above
    // its place, though it can be scrolled to it, is the bug. Watching (off): the page is left where it is until that bug
    // is seen.
    var PLACE_NEAR = 20, PLACE_STILL = 1000, PLACE_GIVE_UP = 10000, PLACES_KEPT = 50;
    var PLACE_INPUTS = ['pointerdown', 'wheel', 'keydown'];
    var places = null; // the entries' places by key, the last scrolled last (a Map: every browser with the API has it)
    var placeShown = null; // the address the last page was shown for: until the next shows, the page up is that one's
    var placeDue = null; // the restore under way

    // ---- the page and its place
    //
    // Looked up by class name at every scroll: browsers keep that list until the document changes, where a selector
    // walks a library's whole grid each time.

    // The page shown: Jellyfin's older pages stay in the document, hidden; of two shown at once, while one takes the
    // other's place, the later. null for none (DogEar's screens hide them all).
    function shownPage() {
        var pages = document.getElementsByClassName('page');
        for (var i = pages.length - 1; i >= 0; i--) {
            if (pages[i].getClientRects().length) {
                return pages[i];
            }
        }
        return null;
    }

    // The tab open on a page that keeps its tabs side by side (Home, the older library pages): its panel's number, null
    // for a page without. Not read from the header, whose tabs stay Home's on the modern library pages
    // (libraryMenu.js 787-791).
    function openTab(page) {
        var panel = page.getElementsByClassName('pageTabContent is-active')[0];
        return panel ? panel.getAttribute('data-index') : null;
    }

    // Whether a list is past its first page of results: built again, it starts on its first (list.js 439-442).
    function pastFirstResults(page) {
        var buttons = page.getElementsByClassName('btnPreviousPage');
        for (var i = 0; i < buttons.length; i++) {
            if (!buttons[i].disabled && buttons[i].getClientRects().length) {
                return true;
            }
        }
        return false;
    }

    // Whether the page up is the one at this address, not still the one before it: shown for it, or a React page (none of
    // those in .mainAnimatedPages, viewContainer.js) that stays as only the address's query changes (Favorites on Home).
    function pageIsHere(page) {
        var here = window.location.href;
        return !placeShown || placeShown === here || (hashRoute(placeShown) === hashRoute(here) &&
            !page.parentNode.classList.contains('mainAnimatedPages'));
    }

    // An address's route, without the tab for the dashboard's user page: the one page that stays as its path changes
    // (users/:userId/:tab, users/edit.tsx 24-26).
    function hashRoute(url) {
        return routeOf(url.slice(url.indexOf('#'))).replace(/^(\/dashboard\/users\/[^/]+)\/.*/, '$1');
    }

    function keepPlace() {
        var page = placeDue || layoutIs('tv') ? null : shownPage();
        var entry = page && pageIsHere(page) && window.navigation.currentEntry;
        if (!entry) {
            return;
        }
        places.delete(entry.key); // to the end: the first is the one scrolled longest ago
        places.set(entry.key, { y: window.scrollY, url: entry.url, width: window.innerWidth, tab: openTab(page), past: pastFirstResults(page) });
        if (places.size > PLACES_KEPT) {
            places.delete(places.keys().next().value);
        }
    }

    function scrollToPlace(y) {
        window.scrollTo({ top: y, behavior: 'instant' });
    }

    // How near its place the page can be scrolled: tried, not worked out, and scrolled back, all in one step of the
    // script, so nothing is drawn in between.
    function placeReach(y) {
        var from = window.scrollY;
        scrollToPlace(y);
        var to = window.scrollY;
        scrollToPlace(from);
        return to;
    }

    function nearPlace(a, b) {
        return Math.abs(a - b) <= PLACE_NEAR;
    }

    // ---- a restore, from the navigation to its end

    function placeNavigate(e) {
        if (e.navigationType === 'push') {
            keepPlace(); // a tab opened, or a tap that ended a restore, moved nothing
        }
        endPlace(); // whatever was due: any navigation is past it
        var to = e.destination, place = e.navigationType === 'traverse' ? places.get(to.key) : null;
        if (place && place.y > PLACE_NEAR && place.url === to.url && to.url !== window.location.href &&
            hashRoute(to.url) !== '/lyrics' && !layoutIs('tv')) {
            placeDue = {
                place: place, page: null, first: null, judged: false, still: null,
                sizes: new window.ResizeObserver(placeChanged), changes: new window.MutationObserver(placeMutated)
            };
            placeDue.giveUp = setTimeout(endPlace, PLACE_GIVE_UP);
            hearPlace('addEventListener');
        }
    }

    // What a due restore listens to, all taken away as it ends.
    function hearPlace(how) {
        document[how]('visibilitychange', placeHidden);
        window[how]('resize', placeChanged);
        PLACE_INPUTS.forEach(function (type) {
            window[how](type, endPlace, { capture: true, passive: true });
        });
    }

    function endPlace() {
        var due = placeDue;
        if (due) {
            placeDue = null;
            clearTimeout(due.giveUp);
            clearTimeout(due.still);
            due.sizes.disconnect();
            due.changes.disconnect();
            hearPlace('removeEventListener');
        }
    }

    function placeHidden() {
        if (document.hidden) {
            endPlace();
        }
    }

    // Each of Jellyfin's pages as it shows. With a restore due, the first at its address: watched for changes from here on.
    function placePageShown(e) {
        var due = placeDue, page = e.target;
        if (!page.classList || !page.classList.contains('page')) {
            return;
        }
        placeShown = window.location.href;
        if (!due || due.page || window.location.href !== due.place.url) {
            return;
        }
        due.page = page;
        due.changes.observe(page, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
        due.changes.observe(document.body, { childList: true }); // Jellyfin's spinner, added as it first shows
        hearParts(due);
        placeChanged();
        window.requestAnimationFrame(function () {
            if (placeDue === due) {
                attempt('a page\'s first frame', placeDrawn, [due, !!(e.detail && e.detail.isRestored)]);
            }
        });
    }

    // What comes later than the page: its parts, by their sizes (its own box doesn't grow with them, site.scss 88-90), and
    // Jellyfin's spinner, once it has shown a first time (loading.ts). Hearing one again only starts the wait again.
    function hearParts(due) {
        for (var part = due.page.firstElementChild; part; part = part.nextElementSibling) {
            due.sizes.observe(part);
        }
        var spinner = document.getElementsByClassName('docspinner')[0];
        if (spinner) {
            due.changes.observe(spinner, { attributes: true, attributeFilter: ['class'] });
        }
    }

    // Of the classes that change on a page only its own (shown, hidden) and a tab panel's (open, closed) count: its
    // cards' change as their pictures load.
    function placeMutated(records) {
        var due = placeDue;
        if (due && records.some(function (r) {
            var on = r.target;
            return r.type === 'childList' || on === due.page || on.classList.contains('pageTabContent') || on.classList.contains('docspinner');
        })) {
            hearParts(due);
            placeChanged();
        }
    }

    // Something changed: the page has to be still from now.
    function placeChanged() {
        var due = placeDue;
        if (due && due.page) {
            clearTimeout(due.still);
            due.still = setTimeout(function () {
                attempt('a page once still', tryPlace, [due, true]);
            }, PLACE_STILL);
        }
    }

    // Shown, as wide as it was, on the tab and the page of results it was left on, and not loading (Jellyfin's spinner).
    function placeReady(due) {
        var place = due.place;
        return due.page.getClientRects().length > 0 && window.innerWidth === place.width &&
            (place.tab === null || openTab(due.page) === place.tab) && pastFirstResults(due.page) === place.past &&
            !document.querySelector('.docspinner.mdlSpinnerActive');
    }

    // The page's first frame: where it is by then, and whether its place could be reached already. Then it isn't judged,
    // whatever keeps it waiting: the browser alone may have put it back.
    function placeDrawn(due, restored) {
        due.first = window.scrollY;
        due.judged = !restored && !nearPlace(placeReach(due.place.y), due.place.y);
        tryPlace(due, false);
    }

    // The page's first frame, or the page still: puts the place back if the page is ready for it, and ends the restore.
    // Still but not ready, or as far down as it goes already, it waits for the next change.
    function tryPlace(due, still) {
        if (!placeReady(due)) {
            return;
        }
        var y = due.place.y, from = window.scrollY, judged = still && due.judged;
        if (nearPlace(from, y)) {
            endPlace();
            if (judged) {
                evidence('back-place', 'clean', routeOf(window.location.hash) + ': back at its place by itself');
            }
            return;
        }
        if (from > PLACE_NEAR && due.first !== null && !nearPlace(from, due.first)) {
            endPlace(); // scrolled since, with nothing in PLACE_INPUTS: a screen reader, a fling
            return;
        }
        var to = placeReach(y), reached = nearPlace(to, y);
        if (!reached && !(still && Math.abs(to - y) < Math.abs(from - y))) {
            return;
        }
        endPlace();
        var went = routeOf(window.location.hash) + ': ' + Math.round(from) + ' to ' + Math.round(to) + ' px';
        if (judged && reached) { // from above it: from below, it could have been reached in the first frame
            bug('back-place', went);
        }
        if (repairing('back-place')) {
            scrollToPlace(y);
            applied('back-place', went);
        }
    }

    FIXES['back-place'] = function () {
        if (!window.navigation || !window.navigation.addEventListener) {
            return;
        }
        places = new Map();
        window.addEventListener('scroll', keepPlace, { passive: true });
        document.addEventListener('pageshow', placePageShown, true);
        window.navigation.addEventListener('navigate', placeNavigate);
    };

    // ================================================================== fix: random-sort: jellyfin-web #8892
    //
    // A library sorted by Random reshuffles while you look at it: at every track change, after marking an item played or
    // a favourite, and on coming back to it a minute or more later (Back from an item). The library page loads its items
    // through the query cache (useGetItemsViewByType, as in libraryView's notes) with no options of its own for Random
    // (useGetItems has some: kept, not fetched again on mount), so the view is fetched again whenever Jellyfin marks
    // ['User', id, 'Items'] stale (QueryClientEventHandler and ItemsContainer at every UserDataChanged message, which the
    // server sends as each item starts and stops playing and at every played or favourite change; the cards' Played and
    // Favourite buttons) and whenever it is shown again over a minute after it came (staleTime), and the server answers in
    // a new order (ORDER BY RANDOM(), no seed). Here, a Random view's answer fetched on this page is kept: its staleTime is
    // TanStack Query's 'static' (never stale: Jellyfin's invalidations still mark it, but neither they nor coming back to
    // it fetch it again), set as jellyfin-web's options for it are made (QueryClient.defaultQueryOptions, wrapped), where
    // Jellyfin sets no staleTime of its own. The items it shows are kept up to date in place: each UserDataChanged
    // message's user data (played, position, favourite) goes into the items it names (Query.setData, as setQueryData
    // does), so played marks and the cards' buttons still change (not a series' unplayed count: the message names the
    // season). Fetched anew as Jellyfin fetches it: after a reload (an answer saved before the page loaded isn't kept),
    // when Jellyfin asks for a refresh after you change items (REFRESH_NEEDED: deleting, editing, adding to a collection
    // or playlist; answers from before it aren't kept), on Jellyfin's own refetch (the library changed), and when you
    // change the sort away from Random (the view's Random answers nothing shows are dropped, so choosing Random again
    // shuffles anew, as on a first visit). Another page, filter or view mode keeps its own answer, as in Jellyfin.
    // Checking: Jellyfin marking a shown Random view stale (its invalidateQueries reaching it, outside a refresh), or the
    // page coming back to one marked stale or older than a minute, while Jellyfin's own options don't keep it (no
    // staleTime 'static' of its own) is the bug: that fetches it again. A UserDataChanged message after which Jellyfin
    // leaves a shown Random view alone for 1.5 s, or either with a staleTime 'static' of Jellyfin's own, is a clean pass.
    // Watching (off): Jellyfin's code runs as it is until that bug is seen.
    var randomKeptFrom = PAGE_LOADED; // answers fetched since are kept: on this page, since the last refresh asked for
    var randomStaleTime = JELLYFIN_STALE_TIME; // the client's default staleTime, read as the query cache is found
    var randomSeen = false; // a Random view's options were made: before, no query is one this fix keeps or judges
    var randomRefreshing = false; // Jellyfin is handling a REFRESH_NEEDED
    var randomMarks = 0, randomMarksNow = 0; // Jellyfin's marks of a shown Random view: all of them; those of this task

    // Whether a library view is sorted by Random (its SortBy, as useGetItems tests it).
    function randomView(view) {
        var by = view && view.settings.SortBy;
        return !!view && Array.isArray(by) && by.indexOf('Random') >= 0;
    }

    // A Random view's answer this fix keeps: fetched on this page since the last refresh asked for.
    function keptRandom(q) {
        var st = q && q.state;
        return !!st && st.data !== undefined && st.dataUpdatedAt >= randomKeptFrom && randomView(libraryView(q.queryKey));
    }

    // A Random view's staleTime, where Jellyfin sets none of its own: 'static' while its answer is kept, else the client's.
    function keepRandom(q) {
        return keptRandom(q) ? 'static' : randomStaleTime;
    }

    // A Random view a page shows, with an answer.
    function shownRandom(q) {
        return randomView(libraryView(q.queryKey)) && q.state.data !== undefined && watched(q);
    }

    // Jellyfin's own staleTime for query q, as options (the query's, or an observer's) have it: under keepRandom, the
    // client's (Jellyfin set none of its own).
    function jellyfinStaleTime(options, q) {
        return options && options.staleTime === keepRandom ? randomStaleTime : staleTimeIn(options, q);
    }

    // Jellyfin's options for a query, as they are made (QueryClient.defaultQueryOptions): a Random view's staleTime,
    // where Jellyfin left it the client's, made keepRandom (repairing).
    function randomOptions(client, args, options) {
        if (!randomView(libraryView(options && options.queryKey))) {
            return;
        }
        randomSeen = true;
        hearUserData(window.ApiClient); // a kept answer takes its played marks from the messages of the server shown
        if (repairing('random-sort') && options.staleTime === randomStaleTime && typeof randomStaleTime !== 'function') {
            options.staleTime = keepRandom;
        }
    }

    // Queries being marked stale (onInvalidate): the shown Random views among them are judged once they are, outside a
    // refresh and a call that fetches nothing again. None looked for before a Random view was seen.
    function randomInvalidating(client, filters) {
        if (!randomSeen || randomRefreshing || (filters && filters.refetchType === 'none')) {
            return null;
        }
        var shown = client.getQueryCache().findAll(filters).filter(shownRandom);
        return function () {
            var now = Date.now();
            shown.forEach(function (q) {
                randomMarked(q, now);
            });
        };
    }

    // Jellyfin marked a shown Random view stale (its invalidateQueries): judged, and where this fix keeps it, counted as
    // stepping in (once a second: two handlers mark it at each message). Counted for randomUserData's judgement, with
    // the marks of this task (a handler of Jellyfin's for the same message, ahead of this fix's, marks it before the fix
    // hears the message).
    function randomMarked(q, now) {
        if (jellyfinStaleTime(q.options, q) === 'static') {
            evidence('random-sort', 'clean', 'Jellyfin keeps a library sorted by Random as it marks it stale');
            return;
        }
        randomMarks++;
        if (!randomMarksNow) {
            Promise.resolve().then(function () { randomMarksNow = 0; });
        }
        randomMarksNow++;
        if (bug('random-sort', 'Jellyfin marked a library sorted by Random stale, which fetches it again in a new order') &&
            q.options.staleTime === keepRandom && keptRandom(q) && !(now - (q.__wcfKeptAt || 0) < 1000)) {
            q.__wcfKeptAt = now;
            applied('random-sort', libraryView(q.queryKey).type + ': kept the random order Jellyfin would have fetched again');
        }
    }

    // Puts a UserDataChanged message's user data (as the server now has it: played, position, favourite; byId, by item
    // id) into the items of the kept Random answers that it names.
    function keepUserData(views, byId) {
        if (!Object.keys(byId).length) {
            return;
        }
        views.forEach(function (q) {
            var answer = q.state.data, items = answer && answer.Items, updated = null;
            if (!keptRandom(q) || !Array.isArray(items) || typeof q.setData !== 'function') {
                return;
            }
            items.forEach(function (item, i) {
                var u = item && item.UserData ? byId[idOf(item.Id)] : null;
                if (u) {
                    updated = updated || items.slice();
                    updated[i] = copyOf(item, { UserData: copyOf(item.UserData, u) });
                }
            });
            if (updated) {
                q.setData(copyOf(answer, { Items: updated }), { manual: true });
            }
        });
    }

    // A UserDataChanged message (onUserDataChanged): its user data put into the kept answers; checking, a shown Random
    // view that Jellyfin leaves alone for USER_DATA_JUDGE_AFTER is a clean pass. Nothing to do while watching, or
    // before a Random view was seen.
    function randomUserData(client, userId, byId) {
        if (!randomSeen || !repairing('random-sort')) {
            return;
        }
        var views = userQueries(client, userId, function (key) {
            return randomView(libraryView(key));
        });
        keepUserData(views, byId);
        var shown = checking('random-sort') ? views.filter(shownRandom) : [], marks = randomMarks - randomMarksNow;
        if (shown.length) {
            setTimeout(function () {
                if (randomMarks === marks && shown.some(shownRandom)) {
                    evidence('random-sort', 'clean', 'Jellyfin left a library sorted by Random as it was after a watch-status change');
                }
            }, USER_DATA_JUDGE_AFTER);
        }
    }

    // LibraryProvider's observer moved (onLibraryViewMove). From a Random answer to another sort of the same view, you
    // changed the sort: the view's Random answers nothing shows are dropped (repairing), so choosing Random again
    // shuffles anew. To a Random answer that Jellyfin's options fetch again on mount (marked stale, or older than their
    // staleTime): the bug, which keepRandom repairs (counted as stepping in); kept by a staleTime 'static' of
    // Jellyfin's own: a clean pass.
    function randomMoved(client, query, view, beforeView, observer) {
        var options = observer.options || {};
        if (beforeView && beforeView.view === view.view && randomView(beforeView) && !randomView(view)) {
            if (repairing('random-sort')) {
                var cache = client.getQueryCache();
                cache.findAll({ queryKey: query.queryKey.slice(0, 6) }).forEach(function (q) {
                    if (randomView(libraryView(q.queryKey)) && q.getObserversCount() === 0) {
                        cache.remove(q);
                    }
                });
            }
            return;
        }
        if (!keptRandom(query) || options.enabled === false || options.refetchOnMount === false) {
            return;
        }
        var t = jellyfinStaleTime(options, query);
        if (t === 'static') {
            evidence('random-sort', 'clean', view.type + ': Jellyfin keeps a library sorted by Random on coming back to it');
        } else if ((query.state.isInvalidated || !(Date.now() - query.state.dataUpdatedAt < t)) &&
            bug('random-sort', view.type + ': coming back to a library sorted by Random fetches it again in a new order') &&
            options.staleTime === keepRandom) {
            applied('random-sort', view.type + ': kept the random order on coming back to it');
        }
    }

    // Jellyfin asked to refresh the items shown (REFRESH_NEEDED, after items were deleted, edited, or added to a
    // collection or playlist): the answers kept so far are Jellyfin's again, so its own handler fetches the shown ones
    // anew, and isn't judged.
    function onRefreshNeeded(obj, args, dispatch) {
        if (obj !== document) {
            return dispatch();
        }
        randomKeptFrom = Date.now() + 1;
        randomRefreshing = true;
        try {
            return dispatch();
        } finally {
            randomRefreshing = false;
        }
    }

    function hookRandomSort(client) {
        randomStaleTime = defaultStaleTime(client);
        if (!afterMethod(client, 'defaultQueryOptions', null, randomOptions)) {
            return; // a query cache of another shape: Jellyfin's as it is
        }
        onInvalidate(client, function (filters) {
            return randomInvalidating(client, filters);
        });
        onLibraryViewMove(client, function (query, view, beforeView, observer) {
            randomMoved(client, query, view, beforeView, observer);
        });
        onUserDataChanged(function (userId, list, byId) {
            randomUserData(client, userId, byId);
        });
    }

    FIXES['random-sort'] = function () {
        withQueryClient(hookRandomSort);
        onTrigger('REFRESH_NEEDED', onRefreshNeeded);
    };

    // ================================================================== fix: stream-position: jellyfin-web #8725
    //
    // Changing quality, audio or (burned-in) subtitles reloads a transcoded video at the position playbackManager
    // reads as player.currentTime() plus the stream's transcoding offset. Once the reload has set the new stream (its
    // offset 0 for HLS), the video element is back at 0 until the new stream starts, so a second change made while the
    // screen is still black reads the position as 0 (or another stream's offset) and the video starts over. The position
    // before the first change is kept; while that change's reload runs (from playbackManager handing the player the
    // item's new stream, within 15 s of the change, to the video element's playing), a further change finds the player's
    // time answered from it, so playbackManager reloads at the kept position. Each change made while one is kept expects a reload of its own: a reload that starts
    // playing while a later change's is still to come (it hasn't started loading) leaves the position kept for that one,
    // so a third quick change, during the second reload, still finds it. A kept position belongs to its item and player,
    // and a seek replaces it; a change that reloads nothing within 15 s lets it go, so no later, unrelated reload
    // (another video's, a seek's) takes it. Only jellyfin-web's video player and its element (video.htmlvideoplayer),
    // whose reload the kept position waits for: Jellyfin's other players reload no video element on the page (the audio
    // player reloads its <audio>, which this fix has never followed; the desktop app's and the Android app's players
    // play outside the page). Another plugin's player and its element are left alone.
    // Checking: a change during a reload where Jellyfin's own position is over 10 s off the kept one is the bug; one
    // where it agrees is a clean pass. Watching (off): Jellyfin's position is used, and the bug reported.
    var STREAM_CHANGES = ['setMaxStreamingBitrate', 'setAudioStreamIndex', 'setSubtitleStreamIndex'];
    var RELOAD_STARTS = 15000; // a change that reloads sets the new stream within this (playbackManager asks the server first)
    var reloadPending = null; // { player, item, ticks, reloading, since, expected (reloads still to start), answerMs }

    // Ticks (1/10,000,000 s) as m:ss.
    function clock(ticks) {
        var s = Math.max(0, Math.round((ticks || 0) / 10000000));
        return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
    }

    function endReload() {
        var p = reloadPending;
        reloadPending = null;
        var player = p && p.player, kept = player && player.__wcfCurrentTime;
        if (kept && player.currentTime === kept.wrapper) {
            // As it was; unless something wrapped it since, whose wrapper stays (this one under it passing straight through).
            if (kept.own) {
                player.currentTime = kept.orig;
            } else {
                delete player.currentTime; // the player's class's again
            }
            delete player.__wcfCurrentTime;
        }
    }

    // The kept position, if it still belongs to what plays: the same player and item, and its reload started in time
    // (once started, for a minute at most).
    function pendingFor(player, item) {
        var p = reloadPending;
        if (p && (p.player !== player || p.item !== item || Date.now() - p.since > (p.reloading ? 60000 : RELOAD_STARTS))) {
            endReload();
            return null;
        }
        return p;
    }

    function answerPosition(player, p, own) {
        var kept = player.__wcfCurrentTime, orig = kept ? kept.orig : player.currentTime;
        if (typeof orig !== 'function') {
            return false;
        }
        // own = floor(10000 * currentTime) + offset: the offset playbackManager adds is own less the player's own part.
        var offset = own - Math.floor(10000 * (Number(orig.call(player)) || 0));
        p.answerMs = Math.max(0, (p.ticks - offset) / 10000);
        if (!kept) {
            var wrapper = function () {
                var r = reloadPending;
                if (arguments.length === 0 && r && r.player === player && r.reloading && r.answerMs !== undefined) {
                    return r.answerMs;
                }
                return orig.apply(player, arguments);
            };
            player.__wcfCurrentTime = { orig: orig, wrapper: wrapper, own: Object.prototype.hasOwnProperty.call(player, 'currentTime') };
            player.currentTime = keepMarks(wrapper, orig);
        }
        return true;
    }

    // jellyfin-web's video player's play: the item's new stream (isReload) starts the reload a kept position waits for.
    // playbackManager's setSrcIntoPlayer sets that stream, and with it the offset it reads the position with, just before.
    function positionPlay(streamInfo, play, player) {
        var p = reloadPending;
        if (p && p.player === player && isReload(streamInfo)) {
            if (p.reloading || Date.now() - p.since <= RELOAD_STARTS) {
                p.reloading = true;
                p.expected = Math.max(0, p.expected - 1);
                p.answerMs = undefined; // a new stream (its own offset): Jellyfin's position is looked at afresh
            } else {
                endReload(); // not the change's reload: that change reloaded nothing
            }
        }
        return play();
    }

    function beforeStreamChange(pm, player, name) {
        if (!jellyfinPlayer(player) || player.id !== 'htmlvideoplayer') {
            return;
        }
        onPlay(player, '__wcfPosition', positionPlay);
        // The position as the change takes it: getPlayerState's may be loading-place's.
        var item = streamItem(player.streamInfo), ticks = pm.getCurrentTicks(player) || 0;
        var p = pendingFor(player, item);
        if (!p) {
            // The current stream plays: Jellyfin's position is right. Kept for a change during the reload.
            reloadPending = { player: player, item: item, ticks: ticks, reloading: false, since: Date.now(), expected: 1 };
            return;
        }
        p.since = Date.now();
        p.expected++;
        if (!p.reloading) {
            p.ticks = ticks; // a stream plays (none of the reloads has started yet, or an earlier one plays): right too
            return;
        }
        if (p.answerMs !== undefined) {
            return; // answered from the kept position already in this reload: Jellyfin reads that again
        }
        if (Math.abs(ticks - p.ticks) <= 10 * 10000000) {
            evidence('stream-position', 'clean', 'Jellyfin kept the position through a change during a reload');
            return;
        }
        if (bug('stream-position', name + ' during a reload: Jellyfin read ' + clock(ticks) + ' instead of ' + clock(p.ticks)) && answerPosition(player, p, ticks)) {
            applied('stream-position', name + ': kept ' + clock(p.ticks) + ' (Jellyfin read ' + clock(ticks) + ')');
        }
    }

    function hookStreamChanges(pm) {
        // Media events don't bubble; on the document in the capture phase they are seen for every video element.
        document.addEventListener('playing', function (e) {
            var p = reloadPending;
            if (p && p.reloading && jellyfinMedia(e.target) && e.target.tagName === 'VIDEO') {
                if (p.expected > 0) {
                    p.reloading = false; // a later change's reload is still to start: kept for it
                } else {
                    endReload();
                }
            }
        }, true);
        STREAM_CHANGES.forEach(function (name) {
            beforeMethod(pm, name, function (self, args) { // (value, player)
                beforeStreamChange(pm, args[1] || pm.getCurrentPlayer(), name);
            });
        });
        // Every seek (seekPercent, seekRelative, the OSD's slider) goes through seek: the position it goes to replaces
        // the kept one.
        beforeMethod(pm, 'seek', endReload);
    }

    FIXES['stream-position'] = function () {
        withPlaybackManager(hookStreamChanges);
    };

    // ================================================================== fix: stream-speed: not reported
    //
    // Every web player: the playback speed drops back to 1x whenever the video reloads its stream (a quality change; an
    // audio track change wherever the browser can't switch tracks itself, Chrome and Firefox among them, or in a
    // transcode; a burned-in subtitle on or off; a seek in a transcode that isn't HLS; the retry after a playback error),
    // and the speed menu then shows 1x, while sessionStorage keeps the speed, so the next item plays at it again. Every
    // such reload is playbackManager's changeStream handing the same item's new stream to player.play (setSrcIntoPlayer),
    // the one play whose streamInfo has resetSubtitleOffset false. htmlVideoPlayer.play gives the same <video> a new
    // source (setCurrentSrc: its src, or hls.js attaching it), and a new source sets playbackRate back to
    // defaultPlaybackRate (1), as the HTML spec says; its promise resolves once the new source plays (playWithPromise).
    // jellyfin-web sets the speed again only in the video page's updatePlaybackRate (video/index.js), on playbackstart
    // and mediastreamschange, which a reload fires neither of. Here the video player (found as playbackManager announces
    // playbackstart with it) has its play wrapped: before a reload, the speed is kept when it is the user's (the
    // sessionStorage playbackRateSpeed playbackManager keeps, other than 1; not a speed SyncPlay set to catch up): the
    // player's own or, while the reload before it hasn't played yet (a change during a reload, the retry of one that
    // failed), that one's. Once the play resolves, a speed back at 1 is set again with player.setPlaybackRate,
    // jellyfin-web's own, so its menu agrees. Any later play (another reload, another item) takes over. A speed the user
    // picks meanwhile is theirs, as it is; other players (audio, remote ones, the Android app's own, the desktop app's)
    // are left alone. Not copying the speed into defaultPlaybackRate at each ratechange, which would keep it through any
    // load: that would keep SyncPlay's speeds too, and hide from the check what Jellyfin does.
    // jellyfin-android #1023 reports the same in the app's own player (ExoPlayer), which no plugin reaches.
    // Checking: the speed once that reload plays (after Jellyfin's own handlers, given a second): still the kept one is a
    // clean pass, back at 1 the bug (and set again). Watching (off): the bug reported, and repaired from then on.
    var SPEED_LOOK = 1000; // checking or watching: Jellyfin's own time to set the speed again once the reload plays
    var speedKept = null; // the latest reload's { player, rate, stream }, until judged; null once a play keeping nothing begins

    // The speed the user picked, as playbackManager keeps it for the session (setPlaybackRate), or null.
    function chosenSpeed() {
        var v = null;
        try {
            v = window.sessionStorage.getItem('playbackRateSpeed');
        } catch (e) { /* none kept */ }
        var r = v === null ? NaN : Number(v);
        return r > 0 && isFinite(r) ? r : null;
    }

    // Before a reload: the speed to set again once it plays, if it is the user's: the player's own, or the one kept for
    // the reload before it, still to play (whose new source set the speed back already).
    function speedToKeep(player, streamInfo) {
        var speed = chosenSpeed(), before = speedKept;
        if (speed === null || speed === 1) {
            return null;
        }
        return player.getPlaybackRate() === speed || (before && before.rate === speed) ? { player: player, rate: speed, stream: streamInfo } : null;
    }

    // Once the reload plays (and Jellyfin's own handlers have run): the speed as Jellyfin left it, unless another play
    // began meanwhile (judged when that plays, if it keeps the speed), or the player was stopped as the reload loaded.
    // A reload cut off by a stop answers as one that plays (playWithPromise takes an AbortError for a play,
    // htmlMediaHelper.js v12.4 201-208), on a player that keeps its <video> at 1x when the stop is for the next item;
    // playbackManager has taken the reload's stream off the player by then (onPlaybackStopped, onPlaybackChanging:
    // playbackmanager.js v12.4 3587, 3635), which setSrcIntoPlayer had put there before the play (1806).
    function judgeSpeed(p) {
        if (speedKept !== p) {
            return;
        }
        speedKept = null;
        if (p.player.streamInfo !== p.stream) {
            return; // stopped, or handed another stream: no reload that played
        }
        var rate = p.player.getPlaybackRate(), after = 'after the video reloaded its stream';
        if (chosenSpeed() !== p.rate) {
            return; // a speed the user picked meanwhile
        }
        if (rate === p.rate) {
            evidence('stream-speed', 'clean', 'Jellyfin kept ' + p.rate + 'x ' + after);
            return;
        }
        if (rate !== 1 || !bug('stream-speed', 'back at 1x instead of ' + p.rate + 'x ' + after)) {
            return; // a speed of SyncPlay's, say
        }
        p.player.setPlaybackRate(p.rate);
        applied('stream-speed', 'set ' + p.rate + 'x again ' + after);
    }

    // The video player's play (onPlay): Jellyfin's play runs and answers as it is.
    function speedPlay(streamInfo, play, player) {
        var kept = null;
        try {
            kept = isReload(streamInfo) ? speedToKeep(player, streamInfo) : null;
        } catch (e) {
            hookFailed('the playback speed', e); // kept nothing
        }
        speedKept = kept;
        var result = play();
        if (kept && result && typeof result.then === 'function') {
            result.then(function () {
                setTimeout(function () {
                    attempt('the playback speed', judgeSpeed, [kept]); // failing, as Jellyfin left it
                }, fixing('stream-speed') ? 0 : SPEED_LOOK);
            }, function () { /* failed: playbackManager retries it (a reload, which takes the kept speed) or stops */ });
        }
        return result;
    }

    // jellyfin-web's video player (htmlVideoPlayer): its play wrapped, once.
    function hookReloads(player) {
        if (!player || player.id !== 'htmlvideoplayer' || typeof player.getPlaybackRate !== 'function' || typeof player.setPlaybackRate !== 'function') {
            return;
        }
        onPlay(player, '__wcfSpeed', speedPlay);
    }

    FIXES['stream-speed'] = function () {
        onPlayerStart(hookReloads);
    };

    // ================================================================== fix: stream-stop: not reported
    //
    // Every web player: Stop pressed while the video (or music) reloads its stream (a quality, audio or burned-in subtitle
    // change, a seek in a transcode that can't seek, the retry after an error) doesn't stop it. playbackManager's
    // changeStreamToUrl sets the player's isChangingStream, waits for apiClient.stopActiveEncodings, then setSrcIntoPlayer
    // hands the new stream to player.play and clears the flag only once that play settles. Stop (playbackManager.stop,
    // player.stop) makes the player fire 'stopped', and onPlaybackStopped returns at once while the flag is set: no stop
    // report, no playbackstop, the queue kept. Stopped during the stopActiveEncodings wait, the new stream then plays
    // anyway (the video player makes itself a new <video>); stopped while that play loads, the player was torn down under
    // it, so nothing plays (and with hls.js destroyed the play never settles), yet playbackManager has it playing, and the
    // server the session. A stop during the change's PlaybackInfo request, before the flag is set, is handled, but the
    // change goes on, and its new stream plays on a player playbackManager no longer has.
    // Here a 'stopped' fired during a playbackManager.stop (never the player's own: a reload fires none) is looked at once
    // Jellyfin's handlers are done with it: no playbackstop, and the flag still set (playbackManager keeps it on the
    // player itself: getPlayerData returns the player), it was set aside. The flag is cleared and that 'stopped' handed to
    // Jellyfin again, still within its dispatch: the player isn't torn down yet (its stop destroys it after), so
    // onPlaybackStopped reads it as at any stop, and stops it: the stop report, playbackstop, the cleared queue. While the
    // new stream loads and Jellyfin reads 0, the report is at where it starts (playerStartPositionTicks): the server would
    // keep the 0 as the resume point. A position above 0 stands: a seek made since, the old stream playing on until the
    // element has the new one, or the saved place loading-place answers. That play's answer is withheld from Jellyfin, and
    // the player's own destroy tears it down if it plays after all. The video player's destroy can't when the stop came
    // before its play gave the <video> its source: play() holds the element (htmlVideoPlayer/plugin.js v12.4 516), then
    // waits (updateVideoUrl, 519: a request on iOS and macOS for a live HLS transcode; getIncludeCorsCredentials, 565 and
    // 654) before the source goes in (577, 660). The stop's destroy takes the element out of the page and off the player
    // (963-1006), play() carries on with it, and it plays outside the page, heard and out of anyone's reach. So the
    // <video> the player had as the reload began is kept, and silenced if the ended load answers with it out of the page.
    // Once Jellyfin has stopped a player (its playbackstop: a Stop, the item's end, or its own stop for something
    // picked for another player, onPlaybackChanging's), a reload reaching it before its next item's play is a change
    // left over (stopped during the stopActiveEncodings wait or the PlaybackInfo request: changeStream needs the stream
    // the stop cleared), and isn't started: its play never answers (an answer would have Jellyfin report the item
    // playing again). So is a reload of another item than the stream the player last played (every change is of the
    // item playing: changeStream takes currentItem): another item picked for the same player during the change, after a
    // Stop or without one (onPlaybackChanging stops the player for it, and nothing ends the change), would otherwise
    // have the old item's stream played over it. A change left over has set its tracks and bitrate on the player and
    // made itself the player's stream, with the flag set: all put back as the player had them (keepLeftOver).
    // Only Jellyfin's own players: another plugin's player that playbackManager drives the same way (a stream change
    // with isChangingStream) handles a stop during the change itself, so nothing is done or judged for it, and its play
    // isn't wrapped.
    // Checking: a stop set aside is the bug, and so is a change left over after a stop (both repaired); a stop Jellyfin
    // handled with the flag set is a clean pass. Watching: the bug reported, and repaired from then on.
    var stopAsked = null; // the player a playbackManager.stop is stopping, until its 'stopped' (or that stop settling)
    var stopsHeard = 0; // playbackManager's playbackstop events (onPlaybackStopped fires one for each stop it handles)

    // jellyfin-web's 'stopped' from a player: one fired while playbackManager.stop stops that player (one of Jellyfin's
    // own) is the user's.
    function onStopped(player, args, dispatch) {
        if (!player || player !== stopAsked || !jellyfinPlayer(player)) {
            return dispatch();
        }
        stopAsked = null; // one stop, one 'stopped'
        if (!listening(player, 'stopped')) {
            return dispatch(); // Jellyfin isn't listening (onPlaybackChanging unbinds it for its own stop): nothing set aside
        }
        var changing = player.isChangingStream === true, before = stopsHeard;
        var result = dispatch();
        // Not handOver's: userStopped dispatches again, and Jellyfin has had its 'stopped'. Failing, stopped as Jellyfin
        // left it.
        attempt('a stop after its listeners', userStopped, [player, changing, before, dispatch]);
        return result;
    }

    // The user's 'stopped', Jellyfin's handlers having run (changing: the flag as it came; before: playbackstop events
    // heard until then). Set aside, it goes to Jellyfin again (dispatch), the flag cleared.
    function userStopped(player, changing, before, dispatch) {
        var reload = player.__wcfReload || null;
        if (stopsHeard > before) {
            if (changing) {
                evidence('stream-stop', 'clean', 'Jellyfin stopped during a stream change');
            }
            return;
        }
        if (player.isChangingStream !== true || !bug('stream-stop', 'Stop during a stream change: Jellyfin set it aside' + (reload ? ' while the new stream loaded' : ''))) {
            return;
        }
        player.isChangingStream = false;
        var start = reload && reload.streamInfo.playerStartPositionTicks;
        var again = function () {
            try {
                dispatch();
            } catch (e) { /* a listener of Jellyfin's failing: its own error, not the fix's; the stop carried out or not */ }
        };
        try {
            if (typeof start === 'number') {
                whileSwapped(foundPm, 'getPlayerState', function (own) {
                    return function (p) {
                        var state = own.apply(this, arguments);
                        if (p === player && state && state.PlayState && !(state.PlayState.PositionTicks > 0)) { // else read right, or loading-place's
                            state.PlayState.PositionTicks = start;
                        }
                        return state;
                    };
                }, again);
            } else {
                again();
            }
        } finally { // the fix failing after the stop was carried out: still carried out
            if (stopsHeard > before) { // else something besides the flag held it back: the bug told, nothing counted
                if (reload) {
                    reload.abandoned = true;
                    player.__wcfReload = null;
                }
                applied('stream-stop', 'carried out a Stop Jellyfin set aside ' + (reload ? 'while a stream change loaded' : 'during a stream change'));
            }
        }
    }

    // A player Jellyfin has stopped (its playbackstop: a Stop, the item's end, or its own stop for another item, picked
    // during a change, onPlaybackChanging's): a reload reaching it before its next item's play is left over. Only once
    // its play is wrapped (its first playbackstart): the wrapper is what an item's first stream clears it at.
    function stoppedNow(player) {
        if (player.__wcfStop) {
            player.__wcfStopped = true;
        }
    }

    // ------------------------------------------------------------------ stream-stop: a load a stop ended

    // Every hls.js the video player is handed (plugin.js v12.4 582), noted on the element it feeds (__wcfHls), from the
    // player's first reload on. The next item's play can put its own on the player before an ended load answers (both
    // waiting on the first download of hls.js: plugin.js v12.4 554-582; seen live on 12.4, where the ended load's then
    // fetched its 30 s of stream unheard and stayed until the page went), and the ended load's is then on the player no
    // more. The player keeps its _hlsPlayer through this.
    function noteHls(player) {
        if (player.__wcfHlsNoted) {
            return;
        }
        var value = player._hlsPlayer;
        Object.defineProperty(player, '_hlsPlayer', {
            configurable: true,
            enumerable: true,
            get: function () {
                return value;
            },
            set: function (hls) {
                value = hls;
                if (hls && hls.media) {
                    hls.media.__wcfHls = hls;
                }
            }
        });
        player.__wcfHlsNoted = true; // once the property is in place
    }

    // The play of one of Jellyfin's own players (onPlay): an item's first stream ends what a stop left; a reload after a
    // stop, or of another item than the stream the player last played (__wcfStream), isn't started.
    function stopPlay(streamInfo, play, player) {
        var reloading = isReload(streamInfo), item = streamItem(streamInfo), playing = streamItem(player.__wcfStream);
        if (!reloading) {
            player.__wcfStopped = false;
            player.__wcfReload = null;
        } else if (player.__wcfStopped) {
            if (bug('stream-stop', 'a stream change went on after the player stopped: its new stream was about to play')) {
                return keepLeftOver(player, streamInfo, 'kept a stream change from playing after the player stopped');
            }
        } else if (item && playing && item !== playing && bug('stream-stop', 'a stream change of the item before went on: its stream was about to play over the next one')) {
            return keepLeftOver(player, streamInfo, 'kept a stream change of the item before from playing over the next one');
        }
        player.__wcfStream = streamInfo;
        if (reloading) {
            player.__wcfChoices = streamChoices(player); // as changeStream has just set them for it
        }
        var n = player.__wcfPlays = (player.__wcfPlays || 0) + 1;
        var video = reloading && player.id === 'htmlvideoplayer' ? document.querySelector('.videoPlayerContainer video') : null;
        if (video) {
            attempt('a player\'s play', noteHls, [player]); // failing, only the player's own hls.js is looked at
        }
        var result = play();
        if (!reloading || !result || typeof result.then !== 'function') {
            return result;
        }
        // Ended by a stop while it loads (abandoned): its answer withheld from Jellyfin, which has stopped, and if it plays
        // after all, torn down as Jellyfin's stop does (unless the player has begun another play since). The <video> it
        // loaded on, if the stop took it out of the page, is no later play's (that makes its own): silenced, whether the load plays or fails.
        var reload = player.__wcfReload = { streamInfo: streamInfo, abandoned: false };
        var ended = function () {
            if (player.__wcfReload === reload) {
                player.__wcfReload = null;
            }
            if (reload.abandoned && video && !video.isConnected) {
                attempt('a player\'s play', silence, [video, player]); // failing, as Jellyfin leaves it
            }
            return reload.abandoned;
        };
        return result.then(function (v) {
            if (!ended()) {
                return v;
            }
            if (player.__wcfPlays === n && typeof player.destroy === 'function') {
                try {
                    tearDown(player);
                } catch (e) {
                    hookFailed('a player\'s play', e); // Jellyfin has stopped: no error for it after that
                }
            }
            return new Promise(noop);
        }, function (e) {
            if (!ended()) {
                throw e;
            }
            return new Promise(noop);
        });
    }

    // A change left over, not started: its play never answers (an answer would have Jellyfin report it playing). Its
    // changeStream and setSrcIntoPlayer have set its tracks and bitrate on the player, made it the player's stream, and
    // set the flag: put back as the player had them (after a stop, no stream; else the stream playing, with its tracks
    // and bitrate), and the flag cleared (left set, Jellyfin would set aside the player's next stop).
    function keepLeftOver(player, streamInfo, what) {
        if (player.streamInfo === streamInfo) {
            player.streamInfo = player.__wcfStopped ? null : player.__wcfStream;
        }
        if (!player.__wcfStopped) {
            putStreamChoices(player, player.__wcfChoices);
        }
        player.isChangingStream = false;
        applied('stream-stop', what);
        return new Promise(noop);
    }

    function hookStops(pm) {
        if (typeof pm.stop !== 'function') {
            return;
        }
        chainMethod(pm, 'stop', function (stop) {
            return function (player) {
                var p = null;
                try {
                    p = player || pm.getCurrentPlayer();
                } catch (e) { /* none known */ }
                stopAsked = p;
                var self = this, args = arguments;
                // the audio player fades out first: its 'stopped' comes as its stop settles
                return afterSettling(function () {
                    return stop.apply(self, args);
                }, function () {
                    if (stopAsked === p) {
                        stopAsked = null;
                    }
                });
            };
        });
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            stopsHeard++;
            if (info && jellyfinPlayer(info.player)) {
                stoppedNow(info.player);
            }
        });
        onPlayerStart(function (player) {
            if (!jellyfinPlayer(player)) {
                return;
            }
            if (onPlay(player, '__wcfStop', stopPlay)) {
                player.__wcfStream = player.streamInfo || null; // its first stream, played before it was wrapped
            }
            player.__wcfChoices = streamChoices(player); // as onPlaybackStarted has just set them
        });
        onTrigger('stopped', onStopped);
    }

    FIXES['stream-stop'] = function () {
        withPlaybackManager(hookStops);
    };

    // ================================================================== fix: stream-early: not reported
    //
    // Every web player: a stream change made before the item's first stream plays (a quality, audio or subtitle change, a
    // seek in a transcode that can't seek in place, or the retry after the first stream failed, right as it starts) plays,
    // but playbackManager goes back to the first stream. playAfterBitrateDetect hands the first stream to player.play,
    // and once that play settles onPlaybackStarted makes it the player's stream (playerData.streamInfo, which is the player
    // itself). A changeStream before then makes its new stream the player's and plays it (setSrcIntoPlayer); the new
    // source aborts the first play, which jellyfin-web's own players answer as played (htmlMediaHelper takes an AbortError
    // for success), and a first play that failed is answered there too: either way onPlaybackStarted comes after the
    // change, and puts the first stream back. From then on playbackManager has the first stream's play session (the next
    // change's stopActiveEncodings stops that one's transcode, leaving the playing one running on the server), address,
    // play method (the dashboard shows Direct Play for a transcode) and media source, and, where a stream has a
    // transcoding offset (a transcode that isn't HLS, started where it was asked for), every position after is off by
    // the difference between the two streams' starts.
    // Here, at the player's playbackstart (onPlaybackStarted's, before any listener): when what the player plays (its
    // currentSrc) is a reload of the item (its _currentPlayOptions) other than the stream Jellyfin has just made the
    // player's, that reload is made the player's stream again. The start report has gone out with the first stream's;
    // the progress reports after it have the right one. Where the reload's source is set after the first stream started
    // (the video player loads hls.js for it first, the first time a slow download), the first stream is what plays at
    // playbackstart: the reload is looked at again as its play settles, the same way. The tracks and bitrate the change
    // asked for (onPlaybackStarted sets the media source's defaults: the server's answer for the change has the same,
    // not the tracks asked for) are put back too, as they were when the reload began to play (one it left to the server
    // keeps the default); for that each of Jellyfin's own players' play is wrapped as it is registered (the first item
    // included), and a reload begun while the item's first stream hadn't started (its streamInfo.started, set once
    // onPlaybackStarted is done) noted. Where the first stream's source was set last (its player waited longer for it),
    // it is the one that plays, and Jellyfin's books are right: left alone.
    // Only Jellyfin's own players with a source (jellyfin-web's audio and video players): another plugin's player is left
    // alone.
    // Checking: the first stream put back over a change that plays is the bug (and repaired); the change kept as the
    // player's stream at playbackstart is a clean pass. Watching: the bug reported, and repaired from then on.
    function onEarlyStart(player, args, dispatch) {
        if (jellyfinPlayer(player)) { // a failure here goes on to Jellyfin's listeners (onTrigger) as if the fix weren't there
            keepEarlyChange(player, false);
        }
        return dispatch();
    }

    // At playbackstart, or (late) as a reload made before the first stream started has played.
    function keepEarlyChange(player, late) {
        var playing = player._currentPlayOptions, kept = player.streamInfo, item = streamItem(playing);
        if (!isReload(playing) || !item || item !== streamItem(kept) || typeof player.currentSrc !== 'function' ||
            String(player.currentSrc() || '').indexOf(playing.url) !== 0) {
            return; // no change made before the first stream played, or its stream isn't the one that plays
        }
        var early = player.__wcfEarly && player.__wcfEarly.stream === playing ? player.__wcfEarly : null;
        if (kept === playing) {
            if (!late) {
                evidence('stream-early', 'clean', 'Jellyfin kept a stream change made before the first stream played');
            }
        } else if (!isReload(kept) && bug('stream-early', 'Jellyfin put the first stream back over a change made before it played')) {
            playing.playbackStartTimeTicks = kept.playbackStartTimeTicks;
            player.streamInfo = playing;
            putStreamChoices(player, early && early.choices);
            applied('stream-early', 'kept the stream of a change made before the first stream played (' + playing.playMethod + ', not the first stream\'s ' + kept.playMethod + ')');
        }
    }

    // The play of one of Jellyfin's own players (onPlay): an item's first stream noted; a reload of it begun before
    // that stream started noted with the tracks and bitrate changeStream has just set for it, and looked at again as it
    // plays.
    function earlyPlay(streamInfo, play, player) {
        var first = player.__wcfFirst, early = null;
        if (!isReload(streamInfo)) {
            player.__wcfFirst = streamInfo;
            player.__wcfEarly = null;
        } else if (first && !first.started && streamItem(first) && streamItem(first) === streamItem(streamInfo)) {
            early = player.__wcfEarly = { stream: streamInfo, choices: streamChoices(player, true) };
        }
        var result = play();
        if (early && result && typeof result.then === 'function') {
            result.then(function () {
                if (player.__wcfEarly === early) {
                    attempt('a player\'s play', keepEarlyChange, [player, true]);
                }
            }, noop);
        }
        return result;
    }

    function watchEarlyPlays(player) {
        if (jellyfinPlayer(player)) {
            onPlay(player, '__wcfEarlyPlay', earlyPlay);
        }
    }

    FIXES['stream-early'] = function () {
        onTrigger('playbackstart', onEarlyStart);
        onEachPlayer(watchEarlyPlays);
    };

    // ================================================================== fix: next-twice: not reported
    //
    // Every web player: Next pressed twice quickly while songs play moves on by one song, not two. playbackManager's
    // nextTrack reads the next item from the queue's place (playbackmanager.js v12.4 line 3216), and that place moves
    // only once the item has started (3229 to 3231, from playAfterBitrateDetect after the player's play() has answered),
    // so a second nextTrack before that start reads the same item and loads it again. Seen live on 12.4 with no plugin:
    // Next twice on the now-playing bar 150 ms apart, and up to 600 ms apart with requests answered 400 ms late. The
    // second load also takes next-stop's Stop with it now and then: next-stop holds one play, and here are two.
    // Here a Next pressed while a pressed Next's song loads is kept back and counted, and given to Jellyfin once that
    // song has started: Jellyfin never has two loads at once, and each nextTrack it gets comes as a song has started.
    // 1. A pressed Next's load begins at a nextTrack for one of Jellyfin's own players whose queue playbackManager runs,
    //    with a song it started in hand (its stream started and not ended) and the queue's next item a song in another
    //    queue entry (not the one playing, as with Repeat One). The call goes on unchanged; the entry, the player and
    //    the time are kept.
    // 2. A nextTrack for such a player during that load (30 s at most) isn't passed on to Jellyfin: one more is owed.
    //    The fixes that stepped into nextTrack after this one (next-stop, early-pause) still see it, as they do without
    //    this fix: a Next is an ask to play to them, kept back or not.
    // 3. When that entry starts in that player (playbackstart, the queue's place at the entry) and the player isn't
    //    paused (a Pause pressed since: early-pause's, or the user's), nextTrack is called once, a microtask after the
    //    start is announced (onPlaybackStarted has returned, 3398; no timer, so with the page hidden too). That call
    //    is a pressed Next as any (rule 1), and what is still owed goes with its load. Jellyfin stops the song passed
    //    over as that call's play begins (onPlaybackChanging, 2646): 2 to 13 ms after its start, seen live.
    // 4. The load and what is owed are forgotten at playbackManager's play, previousTrack, setCurrentPlaylistItem or
    //    stop, at playbackcancelled or playbackerror, at a playbackstop naming no next item, and at any other start.
    // A play of the load's player that fails forgets them too: Jellyfin announces it as a start all the same (2774 to
    // 2777) and handles the failure 100 ms later (2778 to 2783), and a Next carried out meanwhile would run into that.
    // Two Nexts are owed at most (NEXTS_OWED_AT_MOST): a further one during the load is dropped. A key held down sends
    // many: jellyfin-web calls nextTrack at each repeat of a Next key (keyboardNavigation.js 248, inputManager.js 125
    // to 130), and the browser clicks a focused Next button at each repeat of Enter (seen in Chromium). Without the
    // limit, playback would go on by all of them after the key's release; with it, by two at most (each load's start
    // carries one out, and the repeats during the next load top the count up again). Its cost: a fourth press and any
    // later one during a single load is lost.
    // Left alone: a nextTrack while the player's stream has ended, which is Jellyfin's own after a song's end (3599;
    // the mark, 3569), though a Next pressed in that gap looks the same and still loads the coming song twice; videos
    // (jellyfin-web calls nextTrack for them itself: upnextdialog.js 112, mediaSegmentManager.ts 55); a SyncPlay group;
    // another plugin's player; a player with a queue of its own.
    // After an upgrade, at rule 2: the queue's next entry still the one loading is the bug; the queue's place already
    // at the loading entry, and another entry next, is Jellyfin having moved the place at the press (clean). A Jellyfin
    // that fixes this another way reads as the bug: retired by a plugin release then (FixedIn).
    var nextLoad = null; // the pressed Next whose song loads: { entry, player, at }
    var nextsOwed = 0; // the Nexts kept back during it
    var NEXT_LOAD_LASTS = 30000;
    var NEXTS_OWED_AT_MOST = 2;

    function forgetNexts() {
        nextLoad = null;
        nextsOwed = 0;
    }

    function isSong(item) {
        return !!item && item.MediaType === 'Audio';
    }

    // Rules 1 and 2, at a nextTrack naming player or none: whether it is kept back.
    function nextTwiceAsk(pm, player) {
        var p = usersNext(pm, player), stream = p && p.streamInfo;
        if (!p) {
            return false;
        }
        var queue = pm._playQueueManager, info = queue.getNextItemInfo(), next = info && info.item;
        var place = queue.getCurrentPlaylistItemId();
        if (nextLoad && Date.now() - nextLoad.at < NEXT_LOAD_LASTS) {
            if (next && next.PlaylistItemId === nextLoad.entry) {
                var kept = bug('next-twice', 'a Next while the next song loaded would have loaded that song again');
                if (kept && nextsOwed < NEXTS_OWED_AT_MOST) {
                    nextsOwed++;
                }
                return kept;
            }
            if (next && place === nextLoad.entry) {
                evidence('next-twice', 'clean', 'a Next while the next song loaded found the queue already moved on');
            }
        }
        forgetNexts();
        if (stream && stream.started && isSong(stream.item) && isSong(next) && next.PlaylistItemId !== place) {
            nextLoad = { entry: next.PlaylistItemId, player: p, at: Date.now() };
        }
        return false;
    }

    // Rule 3, at each playbackstart.
    function nextTwiceStart(pm, player) {
        var load = nextLoad, owed = nextsOwed;
        forgetNexts();
        if (!load || !owed || player !== load.player || pm._playQueueManager.getCurrentPlaylistItemId() !== load.entry || player.paused()) {
            return;
        }
        Promise.resolve().then(function () {
            attempt('playbackManager.nextTrack', function () {
                pm.nextTrack(player);
                applied('next-twice', 'went on by a Next pressed while the song before was loading');
                if (nextLoad) {
                    nextsOwed = owed - 1; // with that Next's load
                }
            }, []);
        });
    }

    // A play of the load's player failing: nothing owed is carried out at the start Jellyfin announces for it. This
    // answer comes before Jellyfin's own, added to the same promise later.
    function nextTwicePlay(streamInfo, play, player) {
        var result = play();
        if (result && typeof result.then === 'function') {
            result.then(null, function () {
                if (nextLoad && nextLoad.player === player) {
                    forgetNexts();
                }
            });
        }
        return result;
    }

    function hookNextTwice(pm) {
        chainMethod(pm, 'nextTrack', function (method) {
            return function (player) {
                var kept = false;
                try { // not attempt(): one less call at each Next
                    kept = nextTwiceAsk(pm, player);
                } catch (e) {
                    hookFailed('playbackManager.nextTrack', e); // the Next goes on all the same
                }
                return kept ? undefined : method.apply(this, arguments);
            };
        });
        ['play', 'previousTrack', 'setCurrentPlaylistItem', 'stop'].forEach(function (name) {
            beforeMethod(pm, name, forgetNexts);
        });
        onPlaybackEvent(pm, 'playbackstart', function (e, player) {
            nextTwiceStart(pm, player);
        });
        ['playbackcancelled', 'playbackerror'].forEach(function (type) {
            onPlaybackEvent(pm, type, forgetNexts);
        });
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            if (!info || !info.nextItem) {
                forgetNexts();
            }
        });
    }

    FIXES['next-twice'] = function () {
        withPlaybackManager(hookNextTwice);
        onEachPlayer(function (player) {
            if (queuedPlayer(player)) {
                onPlay(player, '__wcfNextTwicePlay', nextTwicePlay);
            }
        });
    };

    // ================================================================== fix: next-repeat: jellyfin-web #7246
    //
    // Every web player: with Repeat One on, the user's Next (the bar, the queue, the video player, a key, a headset, the
    // notification, a remote control) starts the same song or video again. playbackManager's nextTrack plays the queue's
    // getNextItemInfo (playbackmanager.js v12.4 3216), which for Repeat One is the entry playing (playqueuemanager.js
    // 242-244), as it must be for Jellyfin's own nextTrack once an item has ended (3599), which is what repeats it. Seen
    // live on 12.4 with no plugin. Android's media library ignores Repeat One for Next and Previous (Media3's
    // BasePlayer.getRepeatModeForNavigation), and Feishin's Next moves on in the queue too.
    // Here the queue's next entry is the one after, while a user's Next runs (usersNext). Repeat One stays on, for that
    // entry. Hooked after next-twice, whose rules then see that entry as well (a Next it keeps back is counted here when
    // pressed and when carried out).
    // Left alone: the queue's last entry, which Next starts again as Jellyfin has it; a Next as the item ends, which
    // Jellyfin's own nextTrack can still repeat (just after the end; or just before, while the Next waits for the
    // connection's hourly speed test, 2645); a trailer from the web (usersNext); a SyncPlay group, another plugin's
    // player, a player with a queue of its own. Up Next's Start Now (upnextdialog.js 112) is a Next too: it moves on,
    // though the dialog names the episode playing.
    // Not checked: a Jellyfin that has this right gives the same entry, so the fix changes nothing there until a plugin
    // release retires it (FixedIn).

    // The queue's entry after the one playing, as getNextItemInfo gives one, for the user's Next with Repeat One on; null
    // for any other nextTrack.
    function nextOnRepeat(pm, player) {
        var queue = pm._playQueueManager;
        if (!usersNext(pm, player) || queue.getRepeatMode() !== 'RepeatOne') {
            return null;
        }
        var index = queue.getCurrentPlaylistIndex() + 1, item = queue.getPlaylist()[index];
        return item ? { item: item, index: index } : null;
    }

    function hookNextRepeat(pm) {
        chainMethod(pm, 'nextTrack', function (method) {
            return function (player) {
                var self = this, args = arguments, next = attempt('playbackManager.nextTrack', nextOnRepeat, [pm, player]);
                if (!next) {
                    return method.apply(self, args);
                }
                applied('next-repeat', 'went on to the next item with Repeat One on');
                return whileSwapped(pm._playQueueManager, 'getNextItemInfo', function () {
                    return function () { return next; };
                }, function () {
                    return method.apply(self, args); // it asks for the next entry before it returns (3216)
                });
            };
        });
    }

    FIXES['next-repeat'] = function () {
        withPlaybackManager(hookNextRepeat);
    };

    // ================================================================== fix: skipped-load: not reported
    //
    // Every web player: a song or video picked, and something else picked while it still loads: the first one plays all
    // the same once it arrives. Seen live on 12.4 with no plugin (a slow answer held back):
    // - a song over another: the audio player first asks the server for the file's type (a HEAD request, where hls.js may
    //   play: htmlAudioPlayer/plugin.js v12.4 63-88) and gives its element the source only then (207). Until then its
    //   stop finds nothing to stop (246-283), and nothing cancels the request: the song skipped replaces the one that
    //   plays, or plays over the video that does, and is the current item, so a Stop is for it;
    // - picked with nothing playing, a song and a video both play: playbackManager stops nothing for the second pick, as
    //   no player is current until a start is reported (playbackmanager.js v12.4 2642-2648, 3366). A Stop then ends one;
    // - Android app, a song's file loading, a video picked for the app's player: the stop ends the song's load, whose
    //   play answers as if it had started (htmlMediaHelper.js v12.4 204-211), and the song is shown as playing during
    //   the video and after it.
    // Here an item still loading as another reaches its player is dropped (as librespot's play_request_id and Shaka
    // Player's operationId_ have it):
    // 1. Each song or video playbackManager hands jellyfin-web's audio or video player is a load, until its play answers.
    // 2. A load is over once playbackManager has stopped its player for another item (the playbackstop naming one), and
    //    passed once one of Jellyfin's players, the apps' included, is handed another song or video. Passed, and in another
    //    player than that one and the current one (which playbackManager has stopped itself), it is torn down.
    // 3. The answer to an over load's HEAD request never comes, so its player never gets the source.
    // 4. An over load's play answers all the same: aborted, or playing (it waited for something else: hls.js, on its way
    //    the first time a page needs it, 179-196). dropLoad (withheld), when
    //    - it plays, its player handed nothing since: silenced;
    //    - or it was passed, or its player is no longer current (let go for the app's player: stale-player); not when it
    //      has taken the element from the item its player was handed after it: Jellyfin then shows it, and can stop it.
    //    Else on to Jellyfin: that late start moves the queue's place (next-stop, "a load a stop ended").
    // 5. A player still current with no stream as its load is dropped is given that load's, as its late start gave it:
    //    playbackManager can't stop a player with none for the next pick, and that pick is lost (3617).
    // The item that reaches a player last wins, not the one picked last: nothing ties a stream to its pick. With nothing
    // playing, a film's request can answer after the song picked over it. Jellyfin then plays both; here the film takes
    // the place of a song still loading, and one that has started plays on with it.
    // jellyfin-web's theme media passes over nothing but theme media: it isn't the user's pick. Left alone: a stream's
    // reload (stream-stop and stream-early see to those); a SyncPlay group, which waits for each start; a Live TV channel,
    // whose stream on the server only a stop report closes (liveStream); photos and books, which play beside a song;
    // another plugin's player. A Stop while an item loads is next-stop's.
    // Not checked after an upgrade: a load dropped here never gets to show whether Jellyfin would have dropped it.
    // Retired by a plugin release (FixedIn).
    var openLoads = []; // the loads: { stream, player }, and once so: over, passed, told, el (noteElement)
    var OPEN_LOADS_AT_MOST = 6; // a load whose play never answers is forgotten after that many more

    // A stream of jellyfin-web's theme media, as themePlay for its play.
    function themeStream(stream) {
        return stream.aspectRatio === 'cover' && stream.fullscreen === false;
    }

    // Whether a load is ended by a stream one of Jellyfin's players goes on to: theme media ends theme media alone.
    function endedBy(stream, load) {
        return !themeStream(stream) || themeStream(load.stream);
    }

    // Whether url is a load's: its stream's, with the place to start at (#t=) or not.
    function isStreamUrl(url, load) {
        return String(url).split('#')[0] === load.stream.url;
    }

    function closeLoad(load) {
        openLoads = openLoads.filter(function (l) { return l !== load; });
    }

    // The element a load began on, noted before the player's destroy lets go of it.
    function noteElement(load) {
        load.el = load.el || loadElement(load.player);
    }

    function tellDropped(load) {
        if (!load.told) {
            load.told = true;
            applied('skipped-load', 'kept an item from playing: another was picked while it loaded');
        }
    }

    // Rule 2: next, one of Jellyfin's players, is handed a stream.
    function passLoads(next, stream) {
        openLoads.forEach(function (load) {
            var player = load.player;
            if (load.passed || !endedBy(stream, load)) {
                return;
            }
            load.over = load.passed = true;
            if (player !== next && player !== currentPlayer(foundPm)) {
                if (player.streamInfo === load.stream) {
                    player.streamInfo = null; // as onPlaybackChanging leaves a player it stops
                }
                noteElement(load);
                tellDropped(load);
                attempt('a player\'s play', tearDown, [player]);
            }
        });
    }

    // Whether a load's player has it in its element, given nothing else since.
    function holdsElement(load) {
        var el = loadElement(load.player);
        return load.player.__wcfLastLoad === load && !!el && hasSource(el);
    }

    // Whether a load's hls.js, come late, has the element of the item its player was handed after it.
    function tookElement(load) {
        var player = load.player;
        return !!player._hlsPlayer && isStreamUrl(player.currentSrc(), load);
    }

    // Rule 4: whether a load's answer is withheld.
    function dropsAnswer(load) {
        return load.over && (holdsElement(load) ||
            ((load.passed || load.player !== currentPlayer(foundPm)) && !tookElement(load)));
    }

    // Rules 3 to 5: a load's answer withheld.
    function dropLoad(load) {
        var player = load.player;
        closeLoad(load);
        tellDropped(load);
        silenceOrphan(player, load);
        if (holdsElement(load)) {
            tearDown(player);
        }
        if (!player.streamInfo && player === currentPlayer(foundPm)) {
            player.streamInfo = load.stream;
        }
    }

    // The play of one of Jellyfin's players of songs or videos (onPlay).
    function skipPlay(stream, play, player) {
        if (isReload(stream)) {
            return play();
        }
        var load = player.__wcfLastLoad = { stream: stream, player: player }; // a group's too: dropLoad leaves it playing
        if (!foundPm || foundPm.syncPlayEnabled) {
            return play();
        }
        passLoads(player, stream);
        if (!webPlayer(player) || liveStream(stream)) {
            return play();
        }
        openLoads = openLoads.concat(load).slice(-OPEN_LOADS_AT_MOST);
        return answerUnless(play(), function () { // rule 4
            var drop = dropsAnswer(load);
            attempt('a player\'s play', drop ? dropLoad : closeLoad, [load]);
            return drop;
        });
    }

    // Rule 3, at each fetch: the HEAD request of a load. Its address names its play session: a song loading twice has two.
    function skipHead(input, init, result) {
        if (!openLoads.length || !init || init.method !== 'HEAD') {
            return undefined;
        }
        var load = openLoads.filter(function (l) { return isStreamUrl(input, l); })[0];
        return load && answerUnless(result, function () {
            if (load.over) {
                attempt('a player\'s play', dropLoad, [load]);
            }
            return load.over;
        });
    }

    function hookSkippedLoads(pm) {
        onPlaybackEvent(pm, 'playbackstop', function (e, info) { // rule 2
            if (info && info.nextItem) {
                var next = info.nextItem.playOptions || {}; // what its stream copies: theme media's look
                openLoads.forEach(function (load) {
                    load.over = load.over || (load.player === info.player && endedBy(next, load));
                });
            }
        });
        onFetchResult(skipHead);
    }

    FIXES['skipped-load'] = function () {
        withPlaybackManager(hookSkippedLoads);
        onEachPlayer(function (player) {
            if (jellyfinPlayer(player) && (player.canPlayMediaType('Audio') || player.canPlayMediaType('Video'))) {
                onPlay(player, '__wcfSkipPlay', skipPlay);
            }
        });
        onTrigger('stopped', function (player, args, dispatch) { // before the player's destroy
            openLoads.forEach(function (load) {
                if (load.player === player) {
                    noteElement(load);
                }
            });
            return dispatch();
        });
    };

    // ================================================================== fix: next-stop: not reported
    //
    // Every web player: Stop pressed while playbackManager moves on to the next item in the queue (a song, a chapter or
    // an episode ending with another after it, or once Next or another item picked has stopped the one playing) is
    // lost, and the next item plays. At an item's end onPlaybackStopped fires playbackstop naming the next item, keeps
    // the player as the current one and the queue as it is, and plays the next item a moment later: getCurrentUser, then
    // nextTrack, whose playInternal fetches the item and its PlaybackInfo (a moment on a slow network) before
    // player.play. A Stop meanwhile (playbackManager.stop) reaches a player that holds nothing: jellyfin-web's audio
    // player does nothing without a source (htmlMediaHelper's onEndedInternal cleared it at the end), nor does the video
    // player once onPlaybackChanging has torn it down for a song next. So no 'stopped': no playbackstop without a next
    // item, the queue kept, and the next item plays as if Stop hadn't been pressed. Where the stop does reach Jellyfin
    // (the video player fires 'stopped' empty too), the queue is cleared, but a next item whose play is under way plays
    // all the same; and a Stop while that play loads (the audio player's HEAD probe holds back its source) is lost, or,
    // where Jellyfin stops, answered by onPlaybackStarted once the aborted play settles: playbackManager and the server
    // then have the item playing, after the stop, with nothing loaded. Seen live on 12.4: songs, episodes, a video then
    // a song.
    var gap = null; // the gap a Stop counts in: { item, stopped, player, empty, heard, picked, ... }
    var heldGap = null; // the last gap a Stop came in, its next item's play still to be refused, or (underWay) withheld
    var move = null; // Next, Previous or a pick under way from an item playing, before its playbackstop (a gap of no item yet)
    var stopsWithoutNext = 0; // playbackstop events naming no next item for those players: each a stop Jellyfin carried out
    var NEXT_CLEAN_AFTER = 10000;
    var NEXT_HOLD = 30000;
    var NEXT_WAIT = 2000; // how long a Stop waits for onPlaybackChanging's own stop (the fade-out: 0.7 s)
    var themes = false; // whether jellyfin-web has played theme songs or videos on this page load
    var themeItems = {}; // by Id, the items of its theme plays
    var themeOwed = false; // jellyfin-web may owe its theme a stop: from a theme's play until something else starts, or that stop comes (themeStopAnswered)
    var themeTaken = false; // a stop taken for that one as an item picked over the theme was coming

    // ------------------------------------------------------------------ next-stop: the gap, the move and the players

    // Here, from a playbackstop naming a next item (for one of Jellyfin's own players) until playbackstart,
    // playbackcancelled, playbackerror or a new playbackManager.play, a playbackManager.stop is a Stop in the gap. Once
    // it settles, if Jellyfin heard no stop (no playbackstop without a next item for one of those players meanwhile: the
    // player's currentSrc() can't say, the video player's keeping the ended item's), the stopped player's stream (the
    // ended item's, already reported stopped) is let go and its 'stopped' handed to Jellyfin, whose onPlaybackStopped
    // stops as at any Stop (_playNextAfterEnded false: the queue cleared, playbackstop without a next item, the player
    // let go); a nextTrack still to come finds no next item. The gap's next item stays held after the Stop, whatever is
    // picked meanwhile: its play coming after the Stop isn't started (its answer never comes: playbackManager has
    // nothing more to do for it), the player's stream put back as it was (what plays there, or nothing) and, unless
    // something was picked since, Jellyfin's spinner hidden. One under way at the Stop has its answer withheld the same
    // way, and if its media plays after all, it is torn down as Jellyfin's destroyPlayer does (no 'stopped': Jellyfin has
    // stopped), unless the player has begun a play since that no Stop held. With one under way, a play of any entry the
    // item has in the queue at the Stop is held too (queued: Next as the item loads asks for the queue's); another play
    // of the item is a later pick's (an album starting with it), not of that queue. The hold ends with the play refused
    // or withheld, once the item is picked again, or after 30 s. Something picked after the Stop is the user's: no stop
    // is handed to Jellyfin from then on.

    // from: the player the gap or move began from (the one a playbackstop named, or the one playing at the pick).
    function newGap(item, from) {
        return { item: item, from: from, stopped: false, player: null, empty: false, heard: 0, picked: false, counted: false, bug: false, played: false, underWay: false, queued: [] };
    }

    // A playbackManager.stop naming a player that isn't the current one is left to Jellyfin: every Stop the user presses
    // names the current player (the now-playing bar, the remote control page, the video page, the media session all
    // follow playerchange) or none, and the current player changes only in onPlaybackStarted. Such a stop is
    // jellyfin-web's own: remotecontrolautoplay's of the local player a remote device has just taken over from, or a
    // failed play's cleanup of the player it failed in (playAfterBitrateDetect, for an item not from the server or a
    // book). In a gap it would hold the next item and, Jellyfin hearing no stop from a player holding nothing, be taken
    // for the bug. One exception: with no player current, a stop naming the player the gap or move began from is the
    // user's. A player let go as onPlaybackChanging's stop leaves it current with nothing loaded (stale-player lets
    // Jellyfin's go there in the Android app, DogEar its own) is let go without a playerchange, so the now-playing bar's
    // Stop still names it. A Stop naming none then (the Android app's notification, a remote's Stop) is for one of
    // Jellyfin's players the gap or move began from, and Jellyfin's stop is given that player, as the bar's Stop gives
    // it: with none current, Jellyfin's own stop would do nothing, and the Stop would be lost. Another plugin's player is
    // left to that plugin.

    // Whether a playbackManager.stop in gap or move g is the user's Stop (see above): no player named, the current one,
    // or, with none current, the one g began from. One naming none that may be jellyfin-web's own, of its theme, isn't
    // asked here: the stop hook has it first (themeStopAnswered).
    function usersStop(player, current, g) {
        return !player || player === (current || g.from);
    }

    // Only Jellyfin's own players whose queue playbackManager runs: a player with a queue of its own (the Android app's
    // ExoPlayer: getPlaylist) moves on by itself, and no gap opens at its items' ends. Once a gap or move is open, its
    // play is wrapped too: playbackManager hands it the new list once the server has answered (sendPlaybackListToPlayer),
    // and it never becomes current nor announces playbackstart, so that play ends the gap or move, and after a Stop in
    // it isn't started, as a held item's play. Another plugin's player that
    // playbackManager drives handles a stop between its items itself: a gap opens at its playbackstop too, but a Stop
    // in it is left to that player (nothing judged, nothing handed to it), and only the next item's play coming after
    // the Stop in one of Jellyfin's players is held (a book in DogEar's player, then a song: DogEar has Jellyfin stop,
    // but the song's play already under way went on). mpv's players (Jellyfin Desktop) stop as jellyfin-web's do.

    // Each of Jellyfin's own players' play wrapped before the next item plays (it may play in another of them: a song
    // after a video, a film in the Android app's player).
    function wrapNextPlays(pm) {
        pm.getPlayers().forEach(function (player) {
            if (queuedPlayer(player)) {
                onPlay(player, '__wcfNextPlay', nextPlay);
                if (webPlayer(player)) {
                    onPlay(player, '__wcfEndedLoad', endedLoad); // around nextPlay, whose answer it takes
                }
            } else if (jellyfinPlayer(player)) {
                onPlay(player, '__wcfNextPlay', ownQueuePlay);
            }
        });
    }

    // The next item a playbackstop names (its Id): onPlaybackStopped's and onPlaybackChanging's name the item,
    // nextTrack's late one (for another player) its queue entry ({ item, index }).
    function nextOf(info) {
        var next = info.nextItem;
        return (next && (next.Id || (next.item && next.item.Id))) || null;
    }

    // Another plugin's local player whose queue playbackManager runs (DogEar's for books, say).
    function otherQueuedPlayer(player) {
        return !!player && player.isLocalPlayer === true && typeof player.getPlaylist !== 'function' && !jellyfinPlayer(player);
    }

    // ------------------------------------------------------------------ next-stop: a Stop in a gap or a move

    // A Stop pressed just after Next, Previous, a queue entry or something else picked (playbackManager's nextTrack,
    // previousTrack, setCurrentPlaylistItem, play) while the item before still plays comes before that playbackstop:
    // playInternal first fetches the item (and its intros), runs the pre-play checks and checks the network
    // (detectBitrate: a bitrate test once an hour), and only then has onPlaybackChanging stop the item playing. A Stop
    // until then stops that item, and the new one plays after it (playAfterBitrateDetect, with no player to stop, plays
    // it all the same): seen live on 12.4 with Alpha picked while a song played, its intros' fetch held. A Stop while
    // onPlaybackChanging's own stop is under way (the audio player's 0.7 s fade-out when the new item opens in another
    // player) cuts that fade-out short (stop's cancelFadeTimeout), so neither stop's promise ever settles: Jellyfin,
    // which stopped listening to the player's 'stopped' for its own stop, hears neither, and nothing more happens: the
    // song left current and paused, the queue kept, the spinner shown, the server never told it stopped (seen live on
    // 12.4, a video picked while a song played). So such a move (from that call while one of these players holds an
    // item until the playbackstop naming the new item, its play, or playbackstart, playbackcancelled or playbackerror)
    // is a gap too, its new item not known yet: a Stop in it is carried out by Jellyfin as usual, and the move's play
    // that comes after is refused as a held item's is (no playbackstop since: the first play of one of these players;
    // else, at its playbackstop, as a Stop in that gap). While onPlaybackChanging's stop is under way (Jellyfin not
    // listening to that player's 'stopped': it listens again once its stop has ended), the Stop waits for it, 2 s at
    // most, and then is one in the new item's gap. A move begun after the Stop drops it (a pick after the Stop is the
    // user's).
    //
    // A Stop pressed while a first item loads, with no player current, is lost too: stop acts on the player named or
    // the current one (playbackmanager.js v12.4 lines 4066-4078), a player becomes current only as its start is
    // reported (onPlaybackStarted, line 3366), and nothing cancels a play under way, so the item plays when it arrives
    // (seen live on 12.4 with no plugin: a song's file held, a video's PlaybackInfo and file held; stop(), and a TV
    // remote's Stop key). So a playbackManager.play begun with no player current is a move too (first), until its
    // answer: a Stop naming no player in it holds its item as any move's, and, once a player's play is under way, as
    // one in that item's gap. Nothing played, so nothing is handed to Jellyfin (no player to let go, no queue set yet).
    //
    // Left to Jellyfin, the Stop lost as without the fix:
    // - A video whose player's play is under way, first or after an item in another player
    //   (nextPlay). As it begins to play, its player asks for the video page (htmlVideoPlayer's onPlaying: showVideoOsd, before its play answers), which, shown with no player, goes Home or
    //   stays empty (playback/video/index.js v12.4 lines 581-586 and 1668-1714): withholding the play would leave the
    //   user there. A second Stop, once the video plays, stops it. A Stop before the video reaches its player is
    //   carried out.
    // - Any first item once jellyfin-web has played theme media on this page load (themes are off unless the user
    //   turned them on). It stops them by itself, naming no player (themeMediaPlayer.js v12.4 lines 54-60: on a page
    //   with no theme, once a theme's play has answered, until something else starts); such a stop can't be told from
    //   the user's, and when it is owed can't be followed from outside. Such an item is no move.
    // - One in a SyncPlay group (playbackManager.syncPlayEnabled): the group waits for each member's start (syncPlay
    //   QueueCore.js v12.4 lines 169-197), which a withheld play never gives. No move either.
    // - A Live TV channel, first or not (liveStream).
    // - Two items picked while neither has started. A player's play can't be matched to its pick (an album becomes
    //   its songs, a film its intros), so the first move is the latest pick's, and a Stop holds one play, the next to
    //   reach a player: the other goes on as Jellyfin has it. The same for Next pressed while an item picked is
    //   fetched: a Stop then holds the item picked, not the one Next asked for.

    // jellyfin-web stops its theme media by itself, naming no player, as the theme's page is left (themeMediaPlayer.js
    // v12.4 lines 54-60). It owes that stop from a theme play's answer until something that isn't a theme's starts
    // (lines 46-48 and 135-141), or until it has made it. So while it may (themeOwed: from a theme's play, its call or
    // its answer, until a playbackstart of an item that isn't a theme's), the first stop naming no player isn't held as
    // the user's when what is coming isn't a theme's: in the gap of such an item, or in a move begun by a pick that
    // isn't a theme's. Held, it kept the item picked from playing (seen live on 12.4: a film's Play clicked over its
    // theme song, Home opened 0.1 to 2 s later, the film never played; with no plugin it plays from the fade-out's end
    // on). Still held: one before another theme (Next within a theme's songs, the next page's theme picked over this
    // one), which it is for too. Not held, the stop is passed on to Jellyfin, which stops the theme if it still plays
    // and otherwise reaches a player holding nothing, except in two places, where it is answered with nothing done (the
    // theme is being stopped, or has been, by the change itself):
    // - while onPlaybackChanging's stop is under way (Jellyfin not listening to the current player's 'stopped': the
    //   theme song's 0.7 s fade-out for a film): passed on, it cuts the fade-out short and the change never goes on
    //   (above; seen live on 12.4 with no plugin, Home opened 0.1 to 0.5 s after Play: the film never played);
    // - once the current player, the theme's, loads the item picked (its stream, set before its play: playbackmanager.js
    //   v12.4 line 2768): passed on, the stop reaches that load, whose play answers all the same (seen live on 12.4 with
    //   no plugin: a song picked over a theme song, its file held, reported started with nothing playing, or stopped; a
    //   film over a theme video, the same, its saved place lost to the 0:00 it was reported at).
    // A user's own Stop naming no player (a remote's, another device's) that comes first can't be told from it, and is
    // answered the same: the item picked plays. When jellyfin-web's comes doesn't tell them apart: at once for a page
    // with no item, after two requests for an item's page, even once something is picked there, and not at all for a
    // page with the same theme (themeMediaPlayer.js v12.4 lines 80-133). Any later stop, and any naming the player (the
    // now-playing bar's), is held as the user's, but for the first after another pick made while only the theme has
    // started (themeTaken: the one taken may have been the user's).
    // Whether such a stop is answered with nothing done; else it is passed on. h: the gap or move, if one is open (none
    // once a channel loads, or a film over a theme song: nextPlay).
    function themeStopAnswered(h, current) {
        var loads = streamItem(current && current.streamInfo);
        return (!!loads && themeItems[loads] !== true) || (!!h && !!current && !listening(current, 'stopped'));
    }

    // stop: playbackManager's stop under next-stop's step (the fixes hooked before it, then Jellyfin's).
    function onNextStop(pm, info, stop) {
        var other = !!info && otherQueuedPlayer(info.player);
        if (!info || (!other && !queuedPlayer(info.player))) {
            return;
        }
        if (!other) {
            info.player.__wcfPlaying = null;
        }
        if (!info.nextItem) {
            if (!other) {
                stopsWithoutNext++;
            }
            return;
        }
        var next = nextOf(info);
        if (!next) {
            return;
        }
        var m = move;
        move = null; // its gap from here
        if (!gap || gap.item !== next) {
            gap = newGap(next, info.player);
            gap.other = other;
        }
        wrapNextPlays(pm);
        if (m && m.stopped) {
            // The Stop pressed during the move, now one in its gap: Jellyfin's stop (for the first time, if the Stop
            // waited) once this playbackstop has reached every listener.
            var d = m.deferred, player = info.player;
            m.deferred = null;
            var done = stopInGap(gap, player, function () {
                return new Promise(function (resolve) {
                    setTimeout(resolve, 0);
                }).then(d ? d.run : function () {
                    return stop.call(pm, player);
                });
            });
            if (d) {
                d.resolve(done);
            }
        }
    }

    // The entries (PlaylistItemId) item has in playbackManager's queue now; none if it can't be read.
    function queuedEntries(item) {
        try {
            return foundPm._playQueueManager.getPlaylist().filter(function (i) {
                return i.Id === item;
            }).map(function (i) {
                return i.PlaylistItemId;
            });
        } catch (e) {
            return [];
        }
    }

    // A Stop in gap g, for player p: its next item held (its play refused, or withheld), and once Jellyfin's stop (run)
    // has settled, carried out if Jellyfin set it aside. run's answer.
    function stopInGap(g, p, run) {
        gap = null;
        heldGap = g; // its next item's play refused, or withheld as it answers
        g.stopped = true;
        g.queued = queuedEntries(g.item);
        g.player = p;
        g.empty = !holdsSource(p); // where a buggy Jellyfin hears nothing (the audio player after an item's end)
        g.heard = stopsWithoutNext;
        setTimeout(function () {
            if (heldGap === g) {
                heldGap = null;
            }
        }, NEXT_HOLD);
        return afterSettling(run, function () {
            attempt('playbackManager\'s stop', stoppedInGap, [g]); // failing, stopped as Jellyfin left it
        });
    }

    // Next, Previous, a queue entry or a pick while one of those players holds an item: a move, until its playbackstop.
    // first: a pick (playbackManager.play) with no player current is one too, until that play answers.
    function beginMove(pm, first) {
        var player = currentPlayer(pm);
        if (!first && !player && move && move.first) {
            return; // Next, say, while a first item loads: no queue yet (playbackmanager.js v12.4 2369), so Jellyfin does nothing, and that item is still the one coming
        }
        if (move) {
            endMove(move, true); // a pick after a Stop is the user's: that Stop no longer waits
        }
        // Not once a theme has played (a Stop naming none may be jellyfin-web's own), nor in a SyncPlay group (above).
        first = !!first && !player && !themes && !pm.syncPlayEnabled;
        if (first || (queuedPlayer(player) && holdsSource(player))) {
            move = newGap(null, player);
            move.first = first;
            wrapNextPlays(pm);
        }
    }

    // Whether a play is jellyfin-web's theme media (themeMediaPlayer.js playThemeMedia's options).
    function themePlay(options) {
        return !!options && !!options.items && options.enableRemotePlayers === false && themeStream(options);
    }

    // The move over (its new item started, failed or was cancelled, another begun, or its time up): a Stop still waiting
    // for onPlaybackChanging's stop goes to Jellyfin now, unless dropped.
    function endMove(m, drop) {
        if (move === m) {
            move = null;
        }
        var d = m.deferred;
        m.deferred = null;
        if (d) {
            try {
                d.resolve(drop ? undefined : d.run());
            } catch (e) {
                d.resolve(); // Jellyfin's stop failed: as far as it got
            }
        }
    }

    // A Stop in move m, for player p (run: Jellyfin's stop): carried out by Jellyfin, the move's new item held. While
    // onPlaybackChanging's own stop of that player is under way, the Stop waits for it (2 s at most); its answer then
    // settles once it has run.
    function stopInMove(m, p, run) {
        m.stopped = true;
        m.player = p;
        m.heard = stopsWithoutNext;
        setTimeout(function () {
            if (move === m) {
                endMove(m);
            }
        }, NEXT_HOLD);
        if (!p || listening(p, 'stopped')) {
            return run();
        }
        setTimeout(function () {
            endMove(m); // onPlaybackChanging's stop never ended: Jellyfin's stop all the same
        }, NEXT_WAIT);
        return new Promise(function (resolve) {
            m.deferred = { run: run, resolve: resolve };
        });
    }

    // ------------------------------------------------------------------ next-stop: the Stop carried out

    // Checking: a Stop in the gap (or a move) that Jellyfin set aside, or after which the new item was about to play, is
    // the bug (and repaired); a Stop in the gap Jellyfin carried out although the player held nothing (where a buggy
    // Jellyfin hears nothing: the audio player after an item's end), with no play of the next item answered within 10 s,
    // is a clean pass. Watching: the bug reported, and repaired from then on.

    // Whether a playbackManager.play is for item (its items, or the Ids it fetches).
    function playsItem(options, item) {
        var items = (options && (options.items || options.ids)) || [];
        return Array.prototype.some.call(items, function (entry) {
            return entry === item || (entry && entry.Id === item);
        });
    }

    // A playbackManager.stop in the gap, once it has settled. Another plugin's player's stop is that plugin's to carry out.
    function stoppedInGap(g) {
        if (g.other) {
            return;
        }
        if (stopsWithoutNext > g.heard) {
            if (g.empty && checking('next-stop')) {
                setTimeout(function () {
                    if (!g.bug && !g.played) {
                        evidence('next-stop', 'clean', 'Jellyfin carried out a Stop pressed as the next item was starting, and nothing played after');
                    }
                }, NEXT_CLEAN_AFTER);
            }
            return;
        }
        if (!g.player || g.picked || !notedBug(g, 'Stop pressed as the next item was starting: Jellyfin set it aside')) {
            return;
        }
        if (finishStop(g)) {
            stepped(g, 'carried out a Stop Jellyfin set aside as the next item was starting');
        }
    }

    function notedBug(g, detail) {
        g.bug = true;
        return bug('next-stop', detail);
    }

    // One count for each Stop the fix carried out, whatever it took.
    function stepped(g, detail) {
        if (!g.counted) {
            g.counted = true;
            applied('next-stop', detail);
        }
    }

    function holdsSource(player) {
        try {
            return !!player && typeof player.currentSrc === 'function' && !!player.currentSrc();
        } catch (e) {
            return false;
        }
    }

    // Whether the stream a player holds is one of a late start (endedLoad): the server was told it started, so Jellyfin
    // has its stop still to report.
    function lateStart(player) {
        return !!player && !!player.streamInfo && player.streamInfo.__wcfLate === true;
    }

    // Hands Jellyfin the 'stopped' that the player the Stop was for (else player) didn't fire (once: not after Jellyfin
    // has stopped since the Stop, nor once something has been picked since), its stream let go first (but a late
    // start's); whether Jellyfin has carried out the stop now. That player, not the next item's: with a song after a
    // film, the video player is still current, and only its 'stopped' has Jellyfin let it go (removeCurrentPlayer);
    // the audio player, if it never played, fails in Jellyfin's destroyPlayer.
    function finishStop(g, player) {
        player = g.player || player;
        if (stopsWithoutNext > g.heard) {
            return true;
        }
        if (g.other || g.first || g.picked || !listening(player, 'stopped') || !window.Events || typeof window.Events.trigger !== 'function') {
            return false; // another plugin's player; a first item (nothing played); the user's pick goes on; or Jellyfin isn't listening (onPlaybackChanging's own stop, under way)
        }
        if (!lateStart(player)) {
            player.streamInfo = null;
        }
        try {
            window.Events.trigger(player, 'stopped', [{ src: null }]);
        } catch (e) { /* Jellyfin's stop failed part way: as far as it got (the queue reset, playbackstop sent) */ }
        return stopsWithoutNext > g.heard;
    }

    // A play of the next item, not started or withheld: playbackManager isn't to have it (the player's stream what plays
    // there since a pick, else none), nor its spinner unless something was picked since.
    function letGo(g, player, streamInfo) {
        if (player.streamInfo === streamInfo) {
            player.streamInfo = player.__wcfPlaying || null;
        }
        if (!g.picked) {
            hideSpinner();
        }
    }

    // jellyfin-web's loading spinner (loading.ts sets window.Loading).
    function hideSpinner() {
        try {
            window.Loading.hide();
        } catch (e) { /* none shown */ }
    }

    // A held item's play, coming after the Stop (g's): not started (its answer never comes), unless the fix only watches
    // or the play has a live stream open on the server.
    function heldPlay(g, play, player, streamInfo, bugDetail, done) {
        if (liveStream(streamInfo)) {
            g.played = true; // left to Jellyfin (see liveStream), nothing judged: no clean pass either
            return play();
        }
        if (!notedBug(g, bugDetail)) {
            return play();
        }
        try {
            letGo(g, player, streamInfo);
            finishStop(g, player);
            stepped(g, done);
        } catch (e) {
            hookFailed('a player\'s play', e); // not started all the same
        }
        return new Promise(noop);
    }

    // ------------------------------------------------------------------ next-stop: the next item's plays

    // A play that comes after a Stop: the move's (a Stop in it), or the held gap's item (held: whether this play is its
    // item's; its one play). Its answer, in an array (not started, unless the fix only watches), or null: the play goes
    // on. Either way the move is over.
    function playAfterStop(held, play, player, streamInfo) {
        var h = held ? heldGap : null, m = move;
        if (!h || !m || !m.first) {
            move = null; // the move's play: a gap of no item, or the move over (not a first move's at a held item's play: its own is still to come)
        }
        if (h) {
            heldGap = null;
            return [heldPlay(h, play, player, streamInfo, 'Stop pressed as the next item was starting: its play came after the Stop', 'kept the next item from playing after a Stop pressed as it was starting')];
        }
        if (m && m.stopped) {
            return [heldPlay(m, play, player, streamInfo, 'Stop pressed just after Next or a pick: the new item played after it', 'kept an item from playing after a Stop pressed just after Next or a pick')];
        }
        return null;
    }

    // Whether a play is the held gap's: its item's, and with one under way at the Stop, of the queue then.
    function heldOne(streamInfo) {
        var g = heldGap;
        return !!g && streamItem(streamInfo) === g.item && (!g.underWay || g.queued.indexOf(streamInfo.item.PlaylistItemId) >= 0);
    }

    // The play of one of Jellyfin's players with a queue of its own, handed the new list (options.items, see above): the
    // gap of an item it holds, or the move, is over; the held gap's item, or any after a Stop in the move, isn't started.
    function ownQueuePlay(options, play, player) {
        if (gap && playsItem(options, gap.item)) {
            gap = null;
        }
        var after = playAfterStop(!!heldGap && !heldGap.underWay && playsItem(options, heldGap.item), play, player, options);
        return after ? after[0] : play();
    }

    // The play of one of Jellyfin's own players (onPlay), wrapped once a gap opens: the held gap's next item isn't
    // started; the open gap's, under way at a Stop, has its answer withheld. Each play begun is noted on its player, with
    // its gap: the last one begun (one not started is none) says whether what the player loads is still wanted.
    function nextPlay(streamInfo, begin, player) {
        var mine = {}, play = function () {
            mine.load = player.__wcfLoad;
            player.__wcfLastPlay = mine;
            return begin();
        };
        if (isReload(streamInfo)) {
            return play();
        }
        var item = streamItem(streamInfo), first = move && move.first ? move : null;
        if (first && liveStream(streamInfo)) {
            move = null; // left to Jellyfin (see liveStream)
            return play();
        }
        var after = playAfterStop(heldOne(streamInfo), play, player, streamInfo);
        if (after) {
            return after[0];
        }
        if (first && item && streamInfo.mediaType !== 'Video') {
            gap = first; // a first item's play under way: a Stop from here on is one in its gap (not a video's: above)
            first.item = item;
        }
        var g = gap;
        if (!g || item !== g.item) {
            return play();
        }
        var paged = streamInfo.mediaType === 'Video' && streamInfo.fullscreen !== false; // asks for the video page
        if ((paged && player !== g.from) || liveStream(streamInfo)) {
            // Under way from here, and left to Jellyfin, a Stop lost as without the fix (above; liveStream). A video
            // after one in the same player (an episode after another, a film after a theme video) is withheld, below: a
            // Stop empties that player, which then never begins to play, nor asks for the page.
            gap = null;
            return play();
        }
        g.underWay = true;
        mine.gap = g;
        var load = player.__wcfLoad; // endedLoad's
        // Answered after a Stop in its gap (it came while this loaded): withheld, and its media torn down if it plays
        // (tearDown), unless the player has begun a play since that no Stop held. One held doesn't count: this load, if
        // it answers after that one's, has the player.
        return answerUnless(play(), function () {
            if (!g.stopped) {
                return false;
            }
            if (heldGap === g) {
                heldGap = null; // its one play
            }
            if (!notedBug(g, 'Stop pressed while the next item loaded: Jellyfin was about to have it playing')) {
                return false;
            }
            try {
                letGo(g, player, streamInfo);
                finishStop(g, player);
                silenceOrphan(player, load);
                var last = player.__wcfLastPlay;
                if (last.gap && last.gap.stopped && holdsSource(player)) {
                    tearDown(player);
                }
                stepped(g, 'kept the next item, loading at a Stop, from playing');
            } catch (e) {
                hookFailed('a player\'s play', e); // withheld all the same
            }
            return true;
        });
    }

    // ------------------------------------------------------------------ next-stop: a load a stop ended

    // A player's play whose load a stop ended answers as if it had started: the browser refuses the element's play()
    // with an AbortError, which playWithPromise swallows (htmlMediaHelper.js v12.4 lines 204-211), and playbackManager
    // reports a start for a play refused some other way too (playbackmanager.js v12.4 lines 2774-2777). Seen live on
    // 12.4, a film's Resume pressed twice:
    // - Stop as the second press's file loads: that load answers just after the Stop, and Jellyfin and the server have
    //   the film playing, with nothing loaded;
    // - over another item, onPlaybackChanging's stop for the second press ends the first press's load, which answers
    //   just after its playbackstop: that start ended the second press's gap, so a Stop from there on wasn't one in it
    //   (before the file is asked for, the film played after the Stop).
    // So a load is noted as its player is handed it, and a 'stopped' from that player before it answers ends it.
    // - Ended by a Stop, its answer is withheld: the bug, repaired and counted. (Shaka Player does the same: an operation
    //   answers only while its number is the player's latest, lib/player.js operationId_.) nextPlay's part, inside this
    //   one, has the answer first: a Stop in the item's gap is counted there.
    // - Ended by Jellyfin's own stop, for something picked over it, its answer goes on to Jellyfin, which needs it: that
    //   start moves the queue to the item (Next pressed again goes on from there), and gives the player back a stream,
    //   without which onPlaybackChanging throws at the next pick (line 3617) and the pick is lost. But it is a late start
    //   (__wcfLate, on its stream), which ends neither the gap nor the move of what was picked over it.
    // Only jellyfin-web's own audio and video players: their 'stopped' comes as the element is emptied
    // (onEndedInternal), never late from the item before. Not in a SyncPlay group, which waits for each start, nor a
    // channel's stream the Stop's report didn't name (picked twice over nothing, the first press's late start made its
    // own the player's): only a stop report closes it (liveStream), so Jellyfin has it playing, for its next stop.

    // 'stopped' from a player: its loads not answered yet are over, and the element they load on is kept, as the player's
    // destroy, after this, lets go of it.
    function endLoads(player) {
        var load = player && player.__wcfLoad;
        if (load) {
            player.__wcfLoad = null; // the next play's is another
            load.ended = true;
            load.stream = player.streamInfo; // the one this stop's report names
            load.el = loadElement(player);
        }
    }

    // The play of one of those players (onPlay), nextPlay's part in it. load: one for every play since the player's last
    // 'stopped'; the next ends them all.
    function endedLoad(streamInfo, play, player) {
        if (isReload(streamInfo)) {
            return play(); // stream-stop's
        }
        var load = player.__wcfLoad = player.__wcfLoad || { ended: false, stream: null, el: null }, stops = stopsWithoutNext;
        return answerUnless(play(), function () {
            if (load.ended && stopsWithoutNext === stops) {
                streamInfo.__wcfLate = true;
                return false;
            }
            if (!load.ended || foundPm.syncPlayEnabled || (liveStream(streamInfo) && load.stream !== streamInfo) ||
                !bug('next-stop', 'Stop pressed while an item loaded: Jellyfin was about to have it playing')) {
                return false;
            }
            attempt('a player\'s play', letLoadGo, [player, load]); // failing, withheld all the same
            return true;
        });
    }

    // A load ended by a Stop, its answer withheld. Its element, emptied by the stop, given its source after that: silenced
    // out of the page, torn down in it, unless a play begun since the Stop has it (one the Stop ended too hasn't).
    function letLoadGo(player, load) {
        silenceOrphan(player, load);
        var last = player.__wcfLastPlay.load;
        if (last && last.ended) {
            if (load.el && load.el.isConnected && hasSource(load.el)) {
                tearDown(player);
            }
            hideSpinner(); // the answer would have
        }
        applied('next-stop', 'kept an item, loading at a Stop, from being shown as playing');
    }

    // ------------------------------------------------------------------ next-stop: the hooks

    // playbackManager's play: something picked.
    function hookPicks(pm) {
        var picked = function (options) {
            gap = null; // something new: a Stop from here on is for it
            var held = heldGap;
            if (held) {
                held.picked = true;
                if (playsItem(options, held.item)) {
                    heldGap = null; // picked again: played as asked
                }
            }
            var theme = themePlay(options);
            wrapNextPlays(pm); // whether a move begins or not, for endedLoad
            themes = themes || theme; // before the move: a theme's own play is no first item to hold
            beginMove(pm, true);
            // One taken may have been the user's, and jellyfin-web owes its own until something starts: again at each pick.
            themeOwed = themeOwed || theme || themeTaken;
            if (move) {
                move.notTheme = !theme; // what is coming isn't a theme's (themeStopAnswered)
            }
            if (theme) {
                options.items.forEach(function (i) {
                    if (i && i.Id) {
                        themeItems[i.Id] = true;
                    }
                });
            }
            return { theme: theme, first: move && move.first ? move : null };
        };
        chainMethod(pm, 'play', function (play) {
            return function () {
                var self = this, args = arguments;
                var pick = attempt('playbackManager.play', picked, [args[0]]); // failing, the play all the same
                var run = function () {
                    return play.apply(self, args);
                };
                return !pick ? run() : afterSettling(run, function () {
                    // Answered (started, or failed without a word): the first move over (one withheld never answers).
                    // A theme's answer is when jellyfin-web begins to owe it a stop (themeMediaPlayer.js v12.4 46-48).
                    themeOwed = themeOwed || pick.theme;
                    if (pick.first) {
                        endMove(pick.first);
                        if (gap === pick.first) {
                            gap = null;
                        }
                    }
                });
            };
        });
    }

    function hookNextStops(pm) {
        if (typeof pm.stop !== 'function' || typeof pm.getPlayers !== 'function') {
            return;
        }
        var stop = null; // playbackManager's stop under this fix's (the fixes before it, then Jellyfin's), for later too
        chainMethod(pm, 'stop', function (below) {
            stop = below;
            return function (player) {
                var self = this, args = arguments, g = gap, h = g || (move && !move.stopped ? move : null);
                var run = function () {
                    return stop.apply(self, args);
                };
                var current = (h || themeOwed) && currentPlayer(pm);
                if (themeOwed && !player && (g ? themeItems[g.item] !== true : !h || h.notTheme === true)) {
                    themeOwed = false; // taken for jellyfin-web's own, of its theme: it makes one
                    themeTaken = !!h;
                    return repairing('next-stop') && themeStopAnswered(h, current) ? Promise.resolve() : run();
                }
                if (!h || !usersStop(player, current, h)) {
                    return run();
                }
                var stopIn = g ? stopInGap : stopInMove;
                if (player || current || h.other || h.first) {
                    return stopIn(h, player || current, run);
                }
                return stopIn(h, h.from, function () {
                    return stop.call(self, h.from); // naming none, with none current: one of Jellyfin's players h began from
                });
            };
        });
        hookPicks(pm);
        // Jellyfin's own nextTrack at an item's end (and setCurrentPlaylistItem, wrapping round the queue) comes in the
        // gap that end opened: part of it.
        ['nextTrack', 'previousTrack', 'setCurrentPlaylistItem'].forEach(function (name) {
            beforeMethod(pm, name, function () {
                if (!gap) {
                    beginMove(pm);
                }
            });
        });
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            onNextStop(pm, info, stop);
        });
        onPlaybackEvent(pm, 'playbackstart', function (e, player) {
            var late = lateStart(player);
            if (!late) {
                gap = null;
            }
            if (!player || themeItems[streamItem(player.streamInfo)] !== true) {
                themeOwed = themeTaken = false; // something that isn't a theme's has started, late or not (themeMediaPlayer.js v12.4 135-141)
            }
            if (move && !late) {
                endMove(move);
            }
            if (queuedPlayer(player)) {
                player.__wcfPlaying = player.streamInfo || null;
            }
        });
        ['playbackcancelled', 'playbackerror'].forEach(function (type) {
            onPlaybackEvent(pm, type, function () {
                gap = null;
                if (move) {
                    endMove(move);
                }
            });
        });
    }

    FIXES['next-stop'] = function () {
        withPlaybackManager(hookNextStops);
        onTrigger('stopped', function (player, args, dispatch) {
            endLoads(player);
            return dispatch();
        });
    };

    // ================================================================== fix: loading-place: not reported
    //
    // Every web player: a film or an audiobook opened at a place, and stopped or left while its file still loads, goes
    // back to the beginning on the server. playbackManager's stop report takes its position from getPlayerState, which
    // reads the player's currentTime() (playbackmanager.js v12.4 2272; onPlaybackStopped's at 3528, onPlaybackChanging's
    // at 3614). That is 0 until the file's first part is there: the browser goes to the place in the address (#t=,
    // htmlVideoPlayer/plugin.js 602) only then, and where it can't, the player seeks as the item plays
    // (htmlMediaHelper.js 135). The server keeps the 0. Seen live on 12.4 with no plugin: a film opened at 5:00 over
    // another film or a theme video, then Stop, Home or Back while its file loaded.
    // Here an item that hasn't played yet keeps the place it had: until its player first says 'playing' for it, getPlayerState
    // answers the item's saved place (UserData, fetched with it) where Jellyfin reads 0, whatever place it was opened at,
    // sought to or retried from. So the start and progress reports made meanwhile say it too. The server has kept that
    // place before, so reporting it again changes nothing there (UserDataManager.cs v12.4 UpdatePlayState).
    // Left as Jellyfin reads it:
    // - an item that has played since it was opened (a new stream of it, a change's, is no new opening): its saved place
    //   is out of date by then, and a 0 may be the user's, gone back to the beginning. An opening is the item's
    //   playOptions, made anew at each play it is picked for (playbackmanager.js v12.4 2353), so the mark is on them; an
    //   item picked again from the queue keeps those of its first opening (3100, 3222), and so stays marked;
    // - one opened at its beginning (its playOptions' start, not its stream's: a change made before anything loaded has
    //   its stream start at 0 wherever the item was opened), or with no saved place;
    // - one with several versions: the server books the stop on the version played, UserData may be another one's;
    // - players that may not say 'playing' (LOADING_PLAYERS are those whose code does, jellyfin-web's and mpv's), and a
    //   conversion whose stream starts at the place itself (transcodingOffsetTicks), which reads right.
    // Judged and counted at a stop alone (a playbackstop whose state is one read so): Jellyfin having read 0 is the bug.
    // A clean pass is Jellyfin having read a place with the player itself still at 0: one with the player there too may
    // be the browser's doing, as today. Watching, the place is only told as lost, and kept from then on.
    var LOADING_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'mpvaudioplayer', 'mpvvideoplayer'];

    function loadingPlayer(player) {
        return !!player && LOADING_PLAYERS.indexOf(player.id) >= 0;
    }

    // The opening stream plays for (above): its item's playOptions, kept on it as its player is handed it (or, for a player
    // stepped into later, first says 'playing'), as the item can be picked again, with new ones, while it loads or plays.
    // Picked again before that, while the server is asked for the stream, it counts for the second pick.
    function openingOf(stream) {
        return stream.__wcfOpened || (stream.item && stream.item.playOptions);
    }

    function openedPlay(stream, play) {
        stream.__wcfOpened = openingOf(stream);
        return play();
    }

    // The saved place of the item player loads, to keep (above); else 0.
    function unplayedPlace(player) {
        var stream = loadingPlayer(player) && player.streamInfo, opened = stream && openingOf(stream);
        if (!opened || opened.__wcfPlayed || !opened.startPositionTicks || stream.transcodingOffsetTicks ||
            (stream.mediaSource && stream.mediaSource.hasAlternateVersions)) {
            return 0;
        }
        return (stream.item.UserData && stream.item.UserData.PlaybackPositionTicks) || 0;
    }

    function loadingState(state, player) {
        var place = unplayedPlace(player), play = state && state.PlayState;
        if (!place || !play) {
            return;
        }
        if (play.PositionTicks > 0) {
            if (!player.currentTime()) {
                state.__wcfPlace = 'clean';
            }
        } else { // 0, or NaN from a player already torn down
            state.__wcfPlace = place;
            if (repairing('loading-place')) {
                play.PositionTicks = place;
            }
        }
    }

    function loadingStop(e, info) {
        var state = info && info.state, place = state && state.__wcfPlace;
        if (!place) {
            return;
        }
        delete state.__wcfPlace; // Jellyfin can announce one stop twice (3598)
        if (place === 'clean') {
            evidence('loading-place', 'clean', 'Jellyfin kept the place of an item stopped while it loaded');
            return;
        }
        var kept = repairing('loading-place');
        bug('loading-place', 'an item stopped while it loaded: Jellyfin read 0:00 instead of ' + clock(place));
        if (kept) {
            applied('loading-place', 'kept ' + clock(place) + ' for an item stopped while it loaded');
        }
    }

    function hookLoadingPlace(pm) {
        afterMethod(pm, 'getPlayerState', null, function (self, args, state) {
            loadingState(state, args[0] || currentPlayer(pm));
        }, 'playbackManager.getPlayerState');
        onPlaybackEvent(pm, 'playbackstop', loadingStop);
    }

    FIXES['loading-place'] = function () {
        withPlaybackManager(hookLoadingPlace);
        onEachPlayer(function (player) {
            if (loadingPlayer(player)) {
                onPlay(player, '__wcfOpenedPlay', openedPlay);
            }
        });
        onTrigger('playing', function (player, args, dispatch) {
            var stream = player && player.streamInfo, opened = stream && openingOf(stream);
            if (opened) {
                stream.__wcfOpened = opened;
                opened.__wcfPlayed = true;
            }
            return dispatch();
        });
    };

    // ================================================================== fix: early-tracks: not reported
    //
    // Every web player: a stream change made while a new item's first stream loads (a seek in a transcode that can't
    // seek in place, a quality, audio or subtitle change) asks the server for the previous item's audio and subtitle
    // tracks. changeStream builds its PlaybackInfo request from the player's audioStreamIndex and subtitleStreamIndex
    // (playerData is the player itself), read once its player.getDeviceProfile call answers, and keeps them, with
    // secondarySubtitleStreamIndex, as the player's tracks after. playbackManager sets them for a new item only in
    // onPlaybackStarted, from the first stream's media source, whose defaults the server set to the tracks that play
    // asked for (StreamBuilder takes the requested indexes, SetDeviceSpecificData copies them into the defaults): the
    // item page's choice, the one remembered from the item before, or the file's. Until then they are the tracks of the
    // player's previous item (none on its first), so the change asks this item for that track number: another language,
    // a commentary, a subtitle burned in, or one it hasn't (the server then picks its default, losing a track chosen on
    // the item page); stream-early then keeps what the change asked for. Seen live on 12.4, Delta's quality changed as it
    // loaded: opened with its English track (1) picked after Alpha (track 2), the change asked for track 2 (French);
    // after Alpha with subtitles on (stream 0), it asked Delta for subtitle stream 0, its video stream. (The retry after
    // a failed first play isn't hit: a play that fails runs onPlaybackStarted before onPlaybackError retries.)
    // Here each of Jellyfin's own players' play is wrapped as it is registered (the first item included), and its
    // getDeviceProfile: the first stream of an item (a play that isn't a reload) is noted with the tracks the player had
    // and its media source's, which it is given at once, as onPlaybackStarted will (only where the fix is on). A
    // getDeviceProfile call with options is changeStream's (no other caller passes any), made just before it reads the
    // tracks: while that first stream hasn't started (streamInfo.started), the player's tracks still those it had when
    // the play began, where they differ from the stream's, are the bug, and the stream's are put on the player then.
    // Only Jellyfin's own players with a media source on their stream: another plugin's player, and a player handed a
    // list of items (the Android app's ExoPlayer), are left alone.
    // Checking: a change while the first stream loads finding the player's tracks as they were, unlike the stream's, is
    // the bug (and repaired); finding the stream's that the fix didn't put there (Jellyfin set them meanwhile) is a clean
    // pass. A Jellyfin that sets them before the play tells nothing (the fix then never acts), nor one that has
    // changeStream read the stream's instead (the player's tracks look like the bug; putting the stream's there is
    // harmless). Watching: the bug reported, and repaired from then on.
    // The tracks onPlaybackStarted gives the player for a stream's media source.
    function sourceTracks(mediaSource) {
        return {
            audioStreamIndex: mediaSource.DefaultAudioStreamIndex,
            subtitleStreamIndex: mediaSource.DefaultSubtitleStreamIndex,
            secondarySubtitleStreamIndex: mediaSource.DefaultSecondarySubtitleStreamIndex
        };
    }

    // Undefined and null alike: neither asks for a track.
    function sameTracks(a, b) {
        return STREAM_TRACKS.every(function (key) {
            return (a[key] == null ? null : a[key]) === (b[key] == null ? null : b[key]);
        });
    }

    // An item's first stream whose media source's tracks aren't those the player has: noted on the stream (so for as
    // long as it lasts) with the player's (before) and its source's (want), which the player is given at once.
    function earlyTracksPlay(streamInfo, play, player) {
        var source = streamInfo && streamInfo.mediaSource;
        if (source && typeof source === 'object' && !isReload(streamInfo)) {
            var before = streamChoices(player), want = sourceTracks(source);
            if (!sameTracks(before, want)) {
                var opening = streamInfo.__wcfTracks = { before: before, want: want, put: false, counted: false };
                if (fixing('early-tracks')) {
                    putStreamChoices(player, want);
                    opening.put = true;
                }
            }
        }
        return play();
    }

    // changeStream beginning (its getDeviceProfile call), before it reads the player's tracks.
    function earlyTracksChange(player) {
        var stream = player.streamInfo, opening = stream && stream.__wcfTracks;
        if (!opening || stream.started) {
            return;
        }
        var now = streamChoices(player);
        if (!sameTracks(now, opening.want)) {
            if (!sameTracks(now, opening.before) || !bug('early-tracks', 'a change made as an item opened was about to ask for the previous item\'s tracks')) {
                return; // tracks set otherwise meanwhile (a track picked), or watching: as Jellyfin has them
            }
            putStreamChoices(player, opening.want);
            opening.put = true;
        } else if (!opening.put) {
            evidence('early-tracks', 'clean', 'Jellyfin had the new item\'s tracks on the player for a change made as it opened');
            return;
        }
        if (!opening.counted) {
            opening.counted = true;
            applied('early-tracks', 'kept a change made as an item opened from asking for the previous item\'s audio and subtitle tracks');
        }
    }

    function watchEarlyTracks(player) {
        if (jellyfinPlayer(player) && onPlay(player, '__wcfTracksPlay', earlyTracksPlay)) {
            beforeMethod(player, 'getDeviceProfile', function (self, args) {
                var options = args[1];
                if (options && typeof options === 'object') {
                    earlyTracksChange(player);
                }
            });
        }
    }

    FIXES['early-tracks'] = function () {
        onEachPlayer(watchEarlyTracks);
    };

    // ================================================================== fix: early-pause: not reported
    //
    // Every web player: a Pause pressed after a song or video is picked, but before it starts, is lost, and the item
    // plays. playbackManager's pause, unpause and playPause act on the player they name, or else on the current one
    // (playbackmanager.js 12.4, 4088 to 4118), and a player becomes current only when its item's start is reported
    // (onPlaybackStarted, 3366), after its play() has settled (2770). Until then the command reaches nothing, or the
    // player of the item before, already stopped. Seen live on 12.4 with no plugin: a first song or video, Next, an item
    // following another, and a video's first play that failed and was retried. The senders naming no player are the
    // keyboard and other devices (inputManager.js 170 to 178) and the Android app's notification, headset button and
    // unplugged headphones; the now-playing bar's and the video page's buttons name the current player.
    // Here two values are kept, both no at first. pauseWanted: the item on its way is to come paused. pausedBefore:
    // roughly whether Jellyfin's Play/Pause button shows Play while the item is on its way, which only playPause reads.
    // 1. An ask to play (playbackManager's play, nextTrack, previousTrack, setCurrentPlaylistItem) sets pauseWanted to
    //    no, and pausedBefore to whether the current player is paused when it has an item in hand (below), to no when
    //    none is current or it isn't one of Jellyfin's two web players, and leaves it otherwise. A nextTrack while the
    //    current player's stream has ended changes neither: it is Jellyfin's own, after an item's end (3599). The
    //    user's Next looks the same there (pressed in that gap, or after a video's end with next-episode auto-play
    //    off, where Jellyfin never moves on), so it keeps a Pause pressed since that end too: a known limit.
    // 2. An item ending with another to follow (playbackstop naming a next item with an Id, the stopped player's stream
    //    marked ended, 3569) sets pauseWanted to no and pausedBefore to yes. A pick's own playbackstop isn't that: the
    //    old stream is cleared before it (3635, 3643). Nor is the second, late one, whose next item is the queue's
    //    entry, with no Id (3601 to 3608).
    // 3. A command sets both to the same: pause yes, unpause no, playPause, with an item in hand, yes if that player
    //    plays and no if it is paused, and otherwise the opposite of pausedBefore. playPause calls pause or unpause
    //    itself (4094 to 4097): the values are set after Jellyfin's own code has run, so the outer call's stand.
    // 4. When a first play() succeeds on one of Jellyfin's two web players with pauseWanted yes and the player not
    //    paused, that player's pause() is called, before Jellyfin reports the start. Either way pausedBefore becomes
    //    whether the player is paused.
    // 5. A first play() that fails (or its retry failing) pauses nothing and sets pausedBefore to yes: Jellyfin reports
    //    that start all the same (2777) and may retry. That player is remembered: until a retry succeeds, or rule 1 or 2
    //    applies, it has no item in hand, and its retry's success is rule 4's start.
    // A player has an item in hand when it is one of Jellyfin's two web players, its stream hasn't ended and has either
    // started (streamInfo.started, set once the start is reported, 3398) or is a reload of the item it plays (isReload).
    // A command counts only while no player is current or the current one is one of the two, naming no player, the
    // current one, or, with none current, one of the two; never in a SyncPlay group (playbackManager.syncPlayEnabled,
    // syncPlay/ui/players/NoActivePlayer.js 79 and 111, which also puts its own functions in place of these three). It
    // always goes on to Jellyfin unchanged. A stream reloaded while its item plays is not a start. No other player is
    // ever called, not even to ask whether it is paused: another plugin's player sees to its own items.
    // Not checked after an upgrade: when the play settles, a Jellyfin that had fixed this might not have paused the
    // player yet, and a player found paused might only have been refused its play by the browser (app-autoplay's
    // case), so neither the bug nor a clean pass can be told. Retired by a plugin release (FixedIn).
    var pauseWanted = false, pausedBefore = false, pauseFailed = null; // pauseFailed: the player whose first play failed

    function itemInHand(player) {
        var stream = webPlayer(player) && player.streamInfo;
        return !!stream && (!!stream.started || isReload(stream)) && !stream.ended && player !== pauseFailed;
    }

    // Rule 1.
    function earlyPauseAsk(pm, name) {
        var current = pm.getCurrentPlayer();
        if (name === 'nextTrack' && streamEnded(current)) {
            return;
        }
        if (!webPlayer(current)) {
            pausedBefore = false;
        } else if (itemInHand(current)) {
            pausedBefore = !!current.paused();
        }
        pauseWanted = false;
        pauseFailed = null;
    }

    // Rule 3: what a command (pause, unpause or playPause, naming player or none) sets both values to once Jellyfin's
    // own code has run, or null for one that doesn't count.
    function earlyPauseCommand(pm, name, player) {
        var current = pm.getCurrentPlayer();
        if (pm.syncPlayEnabled) {
            return null;
        }
        if (current ? !webPlayer(current) || (player && player !== current) : player && !webPlayer(player)) {
            return null; // another player current, or named
        }
        if (name !== 'playPause') {
            return name === 'pause';
        }
        return itemInHand(current) ? !current.paused() : !pausedBefore;
    }

    // Rules 4 and 5, at each play of one of Jellyfin's two web players: Jellyfin's own answer to the play comes after
    // this one, added to the same promise later.
    function earlyPausePlay(streamInfo, play, player) {
        var result = play();
        if ((isReload(streamInfo) && pauseFailed !== player) || !result || typeof result.then !== 'function') {
            return result;
        }
        result.then(function () {
            attempt('a player\'s start', function () {
                if (pauseFailed === player) {
                    pauseFailed = null;
                }
                if (pauseWanted && repairing('early-pause') && !(foundPm && foundPm.syncPlayEnabled) && !player.paused()) {
                    player.pause();
                    applied('early-pause', 'paused an item whose Pause came while it was loading (' + player.id + ')');
                }
                pausedBefore = !!player.paused();
            }, []);
        }, function () {
            pauseFailed = player;
            pausedBefore = true;
        });
        return result;
    }

    function hookEarlyPause(pm) {
        ['play', 'nextTrack', 'previousTrack', 'setCurrentPlaylistItem'].forEach(function (name) {
            beforeMethod(pm, name, function () {
                earlyPauseAsk(pm, name);
            });
        });
        ['pause', 'unpause', 'playPause'].forEach(function (name) {
            chainMethod(pm, name, function (method) {
                return function (player) {
                    var next = null;
                    try { // not attempt(): one less call at each command
                        next = earlyPauseCommand(pm, name, player);
                    } catch (e) {
                        hookFailed('playbackManager.' + name, e); // the command goes on all the same
                    }
                    var result = method.apply(this, arguments);
                    if (next !== null) {
                        pauseWanted = pausedBefore = next;
                    }
                    return result;
                };
            });
        });
        // Rule 2.
        onPlaybackEvent(pm, 'playbackstop', function (e, info) {
            if (info && info.nextItem && info.nextItem.Id && streamEnded(info.player)) {
                pauseWanted = false;
                pausedBefore = true;
                pauseFailed = null;
            }
        });
    }

    FIXES['early-pause'] = function () {
        withPlaybackManager(hookEarlyPause);
        onEachPlayer(function (player) {
            if (webPlayer(player)) {
                onPlay(player, '__wcfPausePlay', earlyPausePlay);
            }
        });
    };

    // ================================================================== fix: audio-fade: not reported
    //
    // Every web client (jellyfin-web's audio player, the Android app's Web player among them): something played within
    // about 0.7 s of a stop (the user picking another song or chapter just after stopping; code playing right after
    // playbackManager.stop) leaves the audio player's time frozen until the page is reloaded: the now-playing time and
    // slider stand still, no progress is reported between playbackManager's 10 s timer reports, a file played to its end
    // is reported stopped at 0 s, volume changes aren't saved, and the volume stays where the fade-out was cut (seen live
    // in 12.4: 0.55 on the next song). htmlAudioPlayer (plugins/htmlAudioPlayer/plugin.js) fades out on stop(true):
    // fade() sets _isFadingOut and lowers elem.volume by 0.15 every 100 ms, and clears the flag only at its last step;
    // the stop puts back the volume it began at once the fade ends. A stop during the fade (playbackManager's
    // onPlaybackChanging: stop(false) for the same player) begins with cancelFadeTimeout(), so the last step never runs,
    // the first stop's promise never settles, and nothing clears the flag or puts the volume back: onTimeUpdate and
    // onVolumeChange do nothing while it is set, currentTime() falls back to the element, emptied by then at a stop, and
    // createMediaElement sets the saved volume only on the element it first makes (it returns the one it has after that).
    // A second stop(true) cutting the fade fades out again from the cut volume, and puts that one back.
    // Here the audio player (found as playbackManager announces playbackstart with it) has its stop wrapped: the volume a
    // stop's fade began at is kept until the fade ends. A stop that cuts it and begins no fade of its own finds the flag
    // still set (the bug): it is cleared and the volume put back, after Jellyfin's stop has paused the element. The cut
    // stop's promise is left unsettled, as Jellyfin leaves it: that is what drops whatever the new play superseded (a
    // player switch's play, chained on it in playAfterBitrateDetect; remotecontrolautoplay's transfer to a remote player,
    // on playbackManager.stop's). One that fades out again carries the first fade's volume, put back once its own fade
    // ends where Jellyfin put back the cut volume instead. A stop finding the flag set with no fade the fix saw clears it, leaving the volume, which
    // isn't known. A full fade, a stop without one, other players and a TV (no fade there) are left alone.
    // Checking: a stop cutting a fade, then the flag still set or the volume not put back (after a second fade, once that
    // ends), is the bug (and repaired); both as they were, a clean pass. Watching (off): the bug reported, and repaired
    // from then on.
    // After a stop that began no fade of its own (cut: the fade it cut short, if the fix saw it), or once a fade begun by
    // a stop that cut another has ended (cut: that fade, carrying the cut one's volume): the flag still set, or the volume
    // not back where the cut fade began, is the bug.
    function settleFade(player, cut) {
        var elem = player._mediaElement, stuck = player._isFadingOut === true;
        var lowered = !!(cut && elem) && Math.abs(elem.volume - cut.volume) >= 0.001; // within what browsers round off
        if (!stuck && !lowered) {
            if (cut) {
                evidence('audio-fade', 'clean', 'Jellyfin ended the fade-out a stop cut short');
            }
            return;
        }
        if (bug('audio-fade', (stuck ? 'time stuck' : 'volume left lowered') + ' after a stop cut its fade-out short')) {
            player._isFadingOut = false;
            if (lowered) {
                elem.volume = cut.volume;
            }
            applied('audio-fade', stuck ? 'let the audio player report its time again after a stop cut its fade-out short' + (lowered ? ', and put its volume back' : '') : 'put the audio player\'s volume back after a stop cut its fade-out short');
        }
    }

    // Before the audio player's stop (cut: the fade it cuts short, if the fix saw it): whether Jellyfin's stop fades out
    // (but on a TV), and the volume that fade should end at: the one Jellyfin's stop reads, or, fading out again, the cut
    // fade's.
    function fadeAhead(player, destroyPlayer, cut) {
        var elem = player._mediaElement, fades = !!(destroyPlayer && elem && player._currentSrc);
        return { fades: fades, volume: cut ? cut.volume : fades ? elem.volume : null };
    }

    // jellyfin-web's audio player (htmlAudioPlayer): its stop wrapped, once.
    function hookFades(player) {
        if (!player || player.id !== 'htmlaudioplayer' || player.__wcfFade || typeof player.stop !== 'function') {
            return;
        }
        var stop = player.stop;
        var fading = null; // the fade a stop began, { volume: what it began at, cut }, until it ends or is cut
        player.__wcfFade = true;
        var fadeEnded = function (f) {
            if (fading === f) {
                fading = null;
            }
            if (f.cut) {
                settleFade(player, f); // Jellyfin put back the volume this fade began at, the cut one
            }
        };
        player.stop = keepMarks(function (destroyPlayer) {
            var cut = fading;
            fading = null;
            var ahead = attempt('the audio player\'s stop', fadeAhead, [player, destroyPlayer, cut]);
            var result = stop.apply(this, arguments);
            if (!ahead) {
                return result; // failing, as Jellyfin left it
            }
            var fades = ahead.fades, volume = ahead.volume;
            try {
                if (!fades) {
                    if (cut || player._isFadingOut === true) {
                        settleFade(player, cut);
                    }
                } else if ((cut || player._isFadingOut === true) && result && typeof result.then === 'function') {
                    var f = fading = { volume: volume, cut: !!cut }; // (one cut at 0.15 or less fades in a single step)
                    result.then(function () {
                        attempt('the audio player\'s stop', fadeEnded, [f]); // failing, as Jellyfin left it
                    }, noop);
                }
            } catch (e) {
                hookFailed('the audio player\'s stop', e); // as Jellyfin left it
            }
            return result;
        }, stop);
    }

    FIXES['audio-fade'] = function () {
        onPlayerStart(hookFades);
    };

    // ================================================================== fix: still-watching: jellyfin-web #8492
    //
    // Every web client with the Still Watching Prompt on (Settings › Playback; off by default, kept per device): "Are you
    // still watching?" comes up right after the user chose the next episode themselves (Next on the player or the
    // now-playing bar, Shift+N, a media key or headset, the Android app's notification, Up Next's Start Now, Previous,
    // a remote control). The Still Watching plugin (plugins/stillWatching/plugin.ts, a preplay interceptor) starts its
    // session over only for a play's first item (isFirstItem) or once the question is answered; when the session has
    // lasted the set time and the set number of episodes has played or the user has been idle that long (by default
    // 90 min and 3), it asks before every episode. playbackManager's nextTrack and previousTrack call playInternal with the previous media source, so
    // isFirstItem is false (`playOptions.isFirstItem || !prevSource`) for the user's Next as for the automatic advance
    // at an episode's end, which is the same nextTrack: the plugin can't tell them apart. A pick from the queue
    // (setCurrentPlaylistItem) passes no source, so it starts a session already.
    // Here the automatic advance is marked where playbackManager starts it, and any other episode reaching the plugin
    // as a play that isn't a first item is the user's: the plugin gets it as a first item, so it starts its session over
    // there, as when the question is answered, and doesn't ask. Episodes that play on by themselves are counted and
    // asked about as before.
    // Not checked: with the fix on, Jellyfin's decision is never seen (the plugin makes it inside its intercept, on an
    // episode the user chose that reaches it as a new start); with it off, only the question showing would tell.
    var STILL_WATCHING_KEY = '-stillWatchingPrompt'; // the end of userSettings' '<user id>-stillWatchingPrompt'

    // Whether the prompt is on for the user (userSettings.stillWatchingPrompt: missing or 'disabled' when it's off).
    function stillWatchingOn() {
        var value = userSetting(STILL_WATCHING_KEY);
        return !!value && value !== 'disabled';
    }

    // The episode playbackManager is about to play by itself, from one of its stops to the next. Its only automatic next
    // episode is onPlaybackStopped's: when a player's item ends with another queued, its 'playbackstop' names that one
    // as its state's NextItem; then, once it has the signed-in user (ApiClient keeps it once fetched), it calls
    // nextTrack, for a video only if the user has "Play next episode automatically" on (EnableNextEpisodeAutoPlay).
    // With that off the mark goes, and a Next pressed on the ended episode's page is the user's. Its other stops name
    // none: the user's Stop, an error, and the stop of what a new play replaces (onPlaybackChanging, sent once the new
    // item has been through the interceptors, naming it as nextItem only). mediaSegmentManager's skip to the next item,
    // for a segment set to Skip that has no end, would be automatic too but never comes: the server's segments always
    // end (EndTicks, never below StartTicks), and one ending at 0 is never the current one.
    var autoNext = null;

    // A playbackstop listener: its failure listed by onPlaybackEvent.
    function markAutoNext(e, info) {
        autoNext = null;
        var next = info && info.state && info.state.NextItem;
        if (next && next.Type === 'Episode' && repairing('still-watching') && stillWatchingOn()) {
            autoNext = next.Id;
            try {
                window.ApiClient.getCurrentUser().then(function (user) {
                    var config = user && user.Configuration;
                    if (config && !config.EnableNextEpisodeAutoPlay && autoNext === next.Id) {
                        autoNext = null;
                    }
                }, noop);
            } catch (x) {
                hookFailed('the user at a stop', x); // a step the fix takes: the mark kept
            }
        }
    }

    // Whether the plugin is about to judge an episode the user chose: a play that isn't a first item (nextTrack,
    // previousTrack), other than the one playbackManager plays by itself. Only once playbackManager's stops are heard
    // (foundPm), while the prompt is on for the user, and for episodes, the only items the plugin asks about.
    function userChose(options) {
        var item = options && options.item;
        return repairing('still-watching') && !!foundPm && !!item && item.Type === 'Episode' && !options.isFirstItem &&
            item.Id !== autoNext && stillWatchingOn();
    }

    // What the plugin had counted since its session began, for the log (its own fields; nothing where they differ).
    function sessionSoFar(plugin) {
        var played = plugin.playedItems && plugin.playedItems.size, since = plugin.sessionStartTime;
        if (typeof played !== 'number' || !since || typeof since.getTime !== 'function') {
            return '';
        }
        return ' (it had counted ' + played + ' episode' + (played === 1 ? '' : 's') + ' in ' + Math.round((Date.now() - since.getTime()) / 60000) + ' min)';
    }

    // The plugin's intercept, wrapped on the instance pluginManager registered: an episode the user chose gets a copy of
    // the options with isFirstItem true (Jellyfin's play options and the other interceptors keep false). Nothing of
    // playbackManager is wrapped and no item's playOptions changed: SyncPlay's swaps of nextTrack are left alone (its
    // plays are first items), and a cast or the Android app's own player plays on from its own queue, without the plugin.
    function hookStillWatching(plugin) {
        var intercept = plugin.intercept;
        if (typeof intercept !== 'function' || intercept.__wcfStillWatching) {
            return;
        }
        var wrapped = function (options) {
            var copy = null;
            try {
                if (userChose(options)) {
                    var told = 'started Still Watching\'s count over at an episode the user chose, instead of asking' + sessionSoFar(plugin);
                    var made = copyOf(options, { isFirstItem: true });
                    applied('still-watching', told);
                    copy = made; // only once counted: failing before, the play as Jellyfin sends it
                }
            } catch (e) {
                hookFailed('Still Watching', e); // as Jellyfin has it
            }
            return copy ? intercept.call(this, copy) : intercept.apply(this, arguments);
        };
        wrapped.__wcfStillWatching = true;
        plugin.intercept = keepMarks(wrapped, intercept);
        W.found.stillWatching = true;
    }

    FIXES['still-watching'] = function () {
        withPlaybackManager(function (pm) {
            onPlaybackEvent(pm, 'playbackstop', markAutoNext);
        });
        // the plugin as pluginManager registers it (jellyfin-web sets window.Events before it loads its plugins)
        onTrigger('registered', function (obj, args, dispatch) {
            var plugin = args && args[0];
            if (plugin && plugin.id === 'still-watching') { // the plugin's id (plugins/stillWatching/constants.ts)
                hookStillWatching(plugin);
            }
            return dispatch();
        });
    };

    // ================================================================== fix: server-name: jellyfin-web #8753
    //
    // Every web client on 12.x: after signing out and back in (as the same user or another), the top bar and the menu
    // show "Jellyfin" instead of the server's name, and the dashboard's server name and version are blank, for a minute
    // or longer, even after a reload. Signing out (Dashboard.logout) revokes the token, then clears the query cache; a
    // component that renders meanwhile fetches ['SystemInfo'] again with the revoked token, and the server answers 401.
    // The query cache's onError (utils/query/queryClient.ts) answers a 401 with setQueryData(key, null): that turns the
    // refused query, which TanStack Query had marked stale as it does any failed one, into an answer of null counted
    // fresh for jellyfin-web's minute and saved to IndexedDB. So the next sign-in (or a reload within the minute) has
    // nothing to fetch, and ServerButton.tsx and DrawerHeaderLink.tsx show `systemInfo?.ServerName || 'Jellyfin'`. Any
    // query refused with 401 gets the same fresh null (UserViews and SyncPlay's group list were refused too while
    // signing out, before the cache was cleared), and a refusal is never an answer to keep, so every key is looked
    // after. Here, once jellyfin-web's handler has run, a refused query it left as a fresh answer is marked stale
    // (Query.invalidate: marked only, nothing is fetched now, so a revoked token isn't tried again): the null stays, as
    // Jellyfin means, but the next sign-in, page or reload fetches it anew. Heard on the query cache's own events (an
    // error with HTTP 401), looked at a microtask later, after the cache's onError; nothing of jellyfin-web's is wrapped.
    // Checking: a refused query left as a fresh answer is the bug (and marked stale, as the fix always does); one left
    // stale (still failed, marked stale, fetching again) is a clean pass, and so is one jellyfin-web's handler removed
    // (in the cache when refused, gone once the handler has run: nothing else runs in between, and signing out's clear()
    // cancels queries silently, with no refusal heard). One not in the cache when refused tells nothing. Watching (off):
    // the fresh answer is left until that bug is seen.
    function unauthorized(error) {
        return (error && ((error.response && error.response.status) || error.status || error.statusCode)) === 401;
    }

    // Whether the refused query was given an answer counted fresh: a success written since the refusal (setQueryData
    // stamps it now), not marked stale.
    function answeredFresh(q, refusedAt) {
        var st = q && q.state;
        return !!st && st.status === 'success' && !st.isInvalidated && st.dataUpdatedAt >= refusedAt;
    }

    function judgeRefused(cache, query, refusedAt, wasCached) {
        var now = cachedNow(cache, query);
        var fresh = answeredFresh(now, refusedAt);
        if (fresh || answeredFresh(query, refusedAt)) {
            var what = keyWords(query.queryKey);
            if (bug('server-name', what + ': a request refused with 401 was left as a fresh answer') && fresh && typeof now.invalidate === 'function') {
                now.invalidate();
                applied('server-name', what + ': marked the empty answer Jellyfin keeps for a refused request stale, so it is fetched again');
            }
        } else if (now === query) {
            evidence('server-name', 'clean', keyWords(query.queryKey) + ': Jellyfin left a request refused with 401 stale');
        } else if (wasCached) {
            evidence('server-name', 'clean', keyWords(query.queryKey) + ': Jellyfin removed a request refused with 401');
        }
    }

    function hookRefusedQueries(client) {
        var cache = client.getQueryCache();
        onCacheEvent(client, function (event) {
            var action = event.type === 'updated' ? event.action : null, query = event.query;
            if (!action || action.type !== 'error' || !query || !unauthorized(action.error)) {
                return;
            }
            var refusedAt = (query.state && query.state.errorUpdatedAt) || Date.now(), wasCached = cachedNow(cache, query) === query;
            // The cache calls jellyfin-web's onError right after telling its listeners: looked at once that has run.
            Promise.resolve().then(function () {
                attempt('the query cache', judgeRefused, [cache, query, refusedAt, wasCached]); // failing, as Jellyfin left it
            });
        });
    }

    FIXES['server-name'] = function () {
        withQueryClient(hookRefusedQueries);
    };

    // ================================================================== fix: ui-language: jellyfin #18516, jellyfin-web #8708
    //
    // Every web client (browsers, the Android app) whose display language (Settings › Display) isn't the browser's own:
    // Dashboard › Scheduled Tasks switches to the browser's language, and re-sorts, as soon as a task's progress comes in;
    // the dashboard's running-task text and a video's track information (audio and subtitle names) show in the
    // browser's language too. Jellyfin 12.4 localizes each request in the language it asks for (ASP.NET Core request
    // localization: a culture / ui-culture query parameter, else Accept-Language), and fixes a WebSocket's language when
    // it opens (WebSocketManager keeps the upgrade request's culture for every message it sends). jellyfin-web's SDK
    // sends Accept-Language in the display language with its own requests (compat.ts, deviceInfo.languages), but its
    // WebSocket (WebSocketService, @jellyfin/sdk 1.0.2: ws(s)://<server>/socket?ApiKey=<token>; every live update in
    // 12.x goes through it) can carry no header, and the API client's fetches (jellyfin-apiclient: getItem and the
    // dashboard's older pages) send none: the browser's Accept-Language decides both.
    // Here, while jellyfin-web's display language (globalize puts it, lower case, on <html lang>) isn't the browser's
    // first language, a WebSocket opened to the server's /socket without a culture gets ui-culture=<display language>,
    // and a fetch to the server's API (outside /web/) without an Accept-Language gets the one the SDK sends
    // ("fr-ca,fr"). Both are decided as each is made, so a change of display language applies from the next: jellyfin-web
    // reopens its socket itself then (a LANGUAGE_CHANGE updates the SDK, whose update() reopens the socket with
    // updateUrl), and a reconnect after a dropped connection is a new socket too. Where the two languages agree, as for
    // everyone who hasn't picked one, nothing is touched. Counted for each socket, and once a page (and display language)
    // for requests, which are many. A Request object passed to fetch is left as it is (jellyfin-web passes URLs), and so
    // is an init with members it inherits (a Request as the init), which a copy would lose; so is WebSocket on a browser
    // without Proxy.
    // Checking: a server socket, or an API client request, made while the languages differ is the situation. The API
    // client's Authorization names its device (jellyfin-apiclient 1.11.0 setRequestHeaders: "MediaBrowser Client=...,
    // Device=..., DeviceId=..., Version=..., Token=..."); a plugin script's own fetch sends "MediaBrowser Token=..."
    // alone, and tells nothing of jellyfin-web. Carrying a language of jellyfin-web's own (a culture parameter, an
    // Accept-Language) is a clean pass; none is the bug (and the display language is added, as the fix always does).
    // Watching (off): the bug is reported, and that socket or request already gets the language.
    var uiLanguageRequests = ''; // the display language requests were last counted for, on this page

    // The display language when the server would answer in another (it isn't the browser's first language, compared as
    // jellyfin-web names it: lower case, with '-'); '' when they are the same, and before jellyfin-web has set it.
    // Asked on every request: worked out again only when either language changes.
    function displayLanguage() {
        var lang = document.documentElement.getAttribute('lang') || '', nav = window.navigator || {};
        var browser = (nav.languages && nav.languages[0]) || nav.language || '';
        if (lang !== languageSeen[0] || browser !== languageSeen[1]) {
            languageSeen = [lang, browser];
            var l = String(lang).toLowerCase(), b = String(browser).replace(/_/g, '-').toLowerCase();
            // a culture name only: it goes into a header and a URL
            languageShown = /^[a-z]{2,3}(-[a-z0-9]{1,8})*$/.test(l) && l !== b ? l : '';
        }
        return languageShown;
    }

    var languageSeen = [null, null], languageShown = ''; // the languages displayLanguage last saw, and its answer

    // What the SDK sends as Accept-Language for a display language (getLanguages): the culture, then its language.
    function acceptLanguage(culture) {
        var base = culture.split('-')[0];
        return base !== culture ? culture + ',' + base : culture;
    }

    // fetch's headers (headerOf's), in the same form, with one more (a Headers object comes with the browser's, or the
    // polyfill's, Headers).
    function withHeader(headers, name, value) {
        if (headers && typeof headers.get === 'function') {
            var h = new Headers(headers);
            h.set(name, value);
            return h;
        }
        if (Array.isArray(headers)) {
            return headers.concat([[name, value]]);
        }
        var o = headers && typeof headers === 'object' ? copyOf(headers) : {};
        o[name] = value;
        return o;
    }

    // The address to open a WebSocket at instead, in the display language, or null to open it as asked.
    function languageSocket(url) {
        var culture = displayLanguage(), parts = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(url);
        var path = culture && parts ? serverPath(parts[1]) : null;
        if (path !== '/socket') {
            return null;
        }
        if (/[?&](?:ui-)?culture=/i.test(parts[2] || '')) {
            evidence('ui-language', 'clean', 'jellyfin-web opened the server socket in a language of its own');
            return null;
        }
        if (!bug('ui-language', 'the server socket opened without the display language (' + culture + '), so in the browser\'s')) {
            return null;
        }
        applied('ui-language', 'opened the server socket in the display language (' + culture + '), not the browser\'s');
        return parts[1] + (parts[2] ? parts[2] + '&' : '?') + 'ui-culture=' + encodeURIComponent(culture) + (parts[3] || '');
    }

    // Whether every member of o is its own, so that a copy of it (copyOf) has them all.
    function allOwn(o) {
        for (var k in o) {
            if (!Object.prototype.hasOwnProperty.call(o, k)) {
                return false;
            }
        }
        return true;
    }

    // Whether fetch's headers are of a kind headerOf and withHeader read: none, a Headers object, [name, value] pairs or a
    // plain object (another sequence of pairs, a Set say, would lose its members in the copy).
    function readableHeaders(h) {
        if (h === undefined || Array.isArray(h) || (h && typeof h.get === 'function')) {
            return true;
        }
        return Object.prototype.toString.call(h) === '[object Object]' && !(typeof Symbol === 'function' && Symbol.iterator && h[Symbol.iterator]);
    }

    // fetch's init to send instead, with the display language, or null to send the request as it is.
    function languageRequest(input, init) {
        var url = typeof input === 'string' ? input : input && input.href; // a URL object; a Request has none
        var culture = typeof url === 'string' ? displayLanguage() : '', path = null;
        if (culture) {
            try {
                path = serverPath(new URL(url, document.baseURI || window.location.href).href, true);
            } catch (e) { /* not an address */ }
        }
        if (path === null || path.indexOf('/web/') === 0 || (init && (typeof init !== 'object' || !allOwn(init) || !readableHeaders(init.headers)))) {
            return null; // elsewhere, the web client's own files, or an init a copy would lose members of
        }
        var headers = init && init.headers;
        var apiClient = /^MediaBrowser .*\bDeviceId="/i.test(headerOf(headers, 'authorization') || '');
        if (headerOf(headers, 'accept-language') !== null) {
            if (apiClient) {
                evidence('ui-language', 'clean', 'jellyfin-web\'s API client sent a language of its own');
            }
            return null;
        }
        if (apiClient) {
            evidence('ui-language', 'bug', 'jellyfin-web\'s API client sent a request without the display language (' + culture + '), so in the browser\'s');
        }
        if (!repairing('ui-language')) {
            return null;
        }
        var changed = copyOf(init, { headers: withHeader(headers, 'Accept-Language', acceptLanguage(culture)) });
        if (uiLanguageRequests !== culture) {
            uiLanguageRequests = culture;
            applied('ui-language', 'sent jellyfin-web\'s requests in the display language (' + culture + '), not the browser\'s');
        }
        return changed;
    }

    // window.WebSocket becomes a Proxy of itself whose construct step may change the address: instanceof, the
    // constants (WebSocket.OPEN, which the SDK reads) and the prototype stay the browser's own.
    function hookSockets() {
        var WS = window.WebSocket;
        if (typeof WS !== 'function' || typeof Proxy !== 'function' || typeof Reflect !== 'object') {
            return;
        }
        window.WebSocket = new Proxy(WS, {
            construct: function (target, args, newTarget) {
                var asked = null;
                try {
                    asked = args.length ? String(args[0]) : null; // as WebSocket itself reads it
                } catch (e) { /* the caller's: WebSocket fails on it the same way */ }
                var url = asked === null ? null : attempt('a socket opening', languageSocket, [asked]); // failing, opened as asked
                if (url) {
                    args = [url].concat(Array.prototype.slice.call(args, 1));
                }
                return Reflect.construct(target, args, newTarget);
            }
        });
    }

    FIXES['ui-language'] = function () {
        hookSockets();
        onFetchSend(languageRequest);
    };

    // ================================================================== fix: movie-posters: jellyfin-web #8485
    //
    // The modern layout (12.x's default on computers, phones and in the Android app; not the TV or the legacy layouts):
    // a movies library's Movies tab shows every movie as a square instead of a poster when half or more of the page's
    // movies have squarish pictures (concert films, home videos, fan art), or none has a picture of known size. With the
    // Primary image type (the default) ItemsView.tsx asks for CardShape.Auto, and setCardData (cardBuilder.js) picks one
    // shape for the whole page from the median PrimaryImageAspectRatio of its items (imageLoader's
    // getPrimaryImageAspectRatio, snapped to 2:3, 16:9, 1 or 4:3): over 0.8 is square, 1.33 and over backdrop, and no
    // ratio at all square too. The legacy Movies grid always used 'portrait' (movies.js). Here, on that tab, a Movie card
    // Jellyfin made square gets the portrait card's padder (150%) and, under 31.25em, where card.scss makes squares half
    // the row and posters a third, a poster's width; from 31.25em up both widths are the same. Style rules under a class
    // on <html>, there while the page is that tab: React never touches <html>, so its renders aren't fought. The picture
    // fills the taller card as every card picture does (object-fit: cover, its sides cut off), at the width Jellyfin
    // asked for. The image types ItemsView gives shapes of their own (Banner, Disc's squares, Logo, Thumb), a page Auto
    // makes backdrops, the other tabs and libraries, and the TV and legacy layouts are left alone.
    // The tab is read from the library view LibraryProvider renders (onLibraryRender), the view ItemsView draws in that
    // same render: the view type 'movies' (the Movies tab's alone), with an image type in its settings left to Auto. The
    // class follows each render into another view, before React draws its cards, and is set as LibraryProvider's
    // observer is found (after the provider's first render). Only the modern app has a LibraryProvider (AppLayout.tsx;
    // the router is built once, from the layout as the page loads): the legacy and TV layouts' pages never set it.
    // Movie cards drawn on that tab are noticed through a 1 ms style animation of this script's (animationstart): square
    // cards and, while checking, poster cards; one look a moment after each batch. Square cards are the bug (with the
    // rule on, counted as stepping in). Checking: poster cards where Auto would have made squares are a clean pass, the
    // median worked out as setCardData works it out over the items LibraryProvider's last render gave ItemsView (its
    // observer's result), where they are the cards' (matched by their ids); poster cards where Auto makes posters anyway
    // tell nothing. Watching (off): the bug is reported, and the rule is on from then.
    var MOVIE_POSTERS = 'wcf-movie-posters', MOVIES_TAB = 'wcf-movies-tab', MOVIE_DRAWN = 'wcf-movie-drawn';
    var SHAPED_IMAGES = ['Banner', 'Disc', 'Logo', 'Thumb']; // the image types ItemsView gives a shape other than Auto
    var moviesObserver = null, moviesLook = null; // LibraryProvider's observer; the look after a batch of cards

    // LibraryProvider rendering another library view, or its observer found (onLibraryRender): whether that is the
    // Movies tab with an image type left to Auto, as the class on <html>.
    function moviesRender(view, beforeView, observer) {
        moviesObserver = observer;
        document.documentElement.classList.toggle(MOVIES_TAB, view.type === 'movies' && SHAPED_IMAGES.indexOf(view.settings.ImageType) < 0);
    }

    function movieCardsDrawn(e) {
        if (e.animationName === MOVIE_DRAWN && !moviesLook) {
            moviesLook = setTimeout(judgeMovieCards, 0); // once the batch has started: one look for all its cards
        }
    }

    function judgeMovieCards() {
        moviesLook = null;
        if (!document.documentElement.classList.contains(MOVIES_TAB)) {
            return;
        }
        var squares = shownMovieCards('squareCard').length;
        if (squares) {
            var what = squares + (squares === 1 ? ' movie' : ' movies');
            if (bug('movie-posters', 'the Movies tab drew ' + what + ' as squares, not posters') && ruleOn('movie-posters')) {
                applied('movie-posters', 'drew ' + what + ' on the Movies tab as posters, not squares');
            }
            return;
        }
        var posters = checking('movie-posters') && moviesObserver ? shownMovieCards('portraitCard') : [];
        var items = posters.length ? shownItems(posters) : null;
        if (items && autoSquare(items)) {
            evidence('movie-posters', 'clean', 'Jellyfin drew ' + posters.length + ' movies on the Movies tab as posters, where its Auto shape makes squares');
        }
    }

    // The Movie cards of a shape (squareCard, portraitCard) on the page shown: not a page viewContainer keeps hidden
    // (a legacy page's, class hide).
    function shownMovieCards(shape) {
        return Array.prototype.filter.call(document.querySelectorAll('.card.' + shape + '[data-type="Movie"]'), function (c) {
            return !(typeof c.closest === 'function' && c.closest('.hide'));
        });
    }

    // The items LibraryProvider's last render gave ItemsView (its observer's result, which getOptimisticResult keeps),
    // where they are the cards' (the same ids, in the same order); else null.
    function shownItems(cards) {
        var result = typeof moviesObserver.getCurrentResult === 'function' ? moviesObserver.getCurrentResult() : null;
        var items = result && result.data && result.data.Items;
        var ids = Array.prototype.map.call(cards, function (c) { return c.getAttribute('data-id'); }).join();
        return Array.isArray(items) && items.map(function (i) { return i && i.Id; }).join() === ids ? items : null;
    }

    // Whether setCardData gives these items square cards for Auto: the median of their PrimaryImageAspectRatio, snapped
    // as getPrimaryImageAspectRatio snaps it, over 0.8 and under 1.33, or no ratio to go by.
    function autoSquare(items) {
        var ratios = items.map(function (i) { return (i && i.PrimaryImageAspectRatio) || 0; }).filter(Boolean).sort(function (a, b) { return a - b; });
        if (!ratios.length) {
            return true;
        }
        var half = Math.floor(ratios.length / 2), r = ratios.length % 2 ? ratios[half] : (ratios[half - 1] + ratios[half]) / 2;
        [[2 / 3, 0.15], [16 / 9, 0.2], [1, 0.15], [4 / 3, 0.15]].some(function (snap) {
            if (Math.abs(snap[0] - r) <= snap[1]) {
                r = snap[0];
                return true;
            }
            return false;
        });
        return r > 0.8 && r < 1.33;
    }

    FIXES['movie-posters'] = function () {
        var squares = '.' + MOVIE_POSTERS + '.' + MOVIES_TAB + ' .card.squareCard[data-type="Movie"]';
        addStyle(squares + ' .cardPadder-square { padding-bottom: 150%; }\n' +
            '@media not all and (min-width: 31.25em) { ' + squares + ' { width: 33.333333333333333%; } }\n' +
            '@keyframes ' + MOVIE_DRAWN + ' { from { opacity: 1; } to { opacity: 1; } }\n' +
            '.' + MOVIES_TAB + ' .card.squareCard[data-type="Movie"] { animation: ' + MOVIE_DRAWN + ' 1ms; }');
        if (checking('movie-posters')) {
            addStyle('.' + MOVIES_TAB + ' .card.portraitCard[data-type="Movie"] { animation: ' + MOVIE_DRAWN + ' 1ms; }');
        }
        ruleOn('movie-posters');
        document.addEventListener('animationstart', movieCardsDrawn, true);
        withQueryClient(function (client) {
            onLibraryRender(client, moviesRender);
        });
    };

    // ================================================================== fix: cast-repair: jellyfin-android #1842, jellyfin-web #35
    //
    // Chromecast, from Chrome, Edge and the other Chromium browsers and from the Android app: after Disconnect in the
    // cast menu, picking the Chromecast again does nothing, until a reload (or restarting the app) takes it back by
    // itself. Disconnect ends a remote player's session only when the player lists 'EndSession' among its commands
    // (playerSelectionMenu.js disconnectFromPlayer, and the toolbar's RemotePlayActiveMenu.tsx the same), which the
    // Chromecast (getCurrentTargetInfo) doesn't: Disconnect only makes this device's player the active one again, and the
    // cast session stays connected, whatever plays on it playing on. Picking the Chromecast asks it to pair
    // (playbackManager.trySetActivePlayer, ChromecastPlayer.tryPair), which refuses whenever its session is connected
    // (deviceState ACTIVE): 'tryPair failed', and nothing happens. A session that ended without the cast player hearing
    // of it is refused the same way. Here, that refusal, while the Chromecast isn't the active player, is answered
    // instead: a session still connected is taken back (the pairing succeeds at once, as the reload's auto-join would,
    // and the playing bar gets the state the cast player kept up to date meanwhile); one no longer connected is cleared
    // as Jellyfin clears an ended one (sessionUpdateListener(false)), and a Chromecast is asked for again. Where Jellyfin
    // loads its Chromecast player (withCastPlayer).
    // Checking: picking the Chromecast while another player is active and its session from before is still set is the
    // situation; Jellyfin refusing without asking for a Chromecast (launchApp) is the bug (and answered, as the fix
    // always does); pairing it, or asking for one, is a clean pass. Watching (off): the refusal is reported, and that
    // pick answered.
    // Chrome's chrome.cast.Session and the app's bridge both say 'connected' while it is.
    function castSessionAlive(cast) {
        var session = cast.session;
        return !!session && (session.status === undefined || session.status === 'connected');
    }

    // Once playbackManager has made the Chromecast the active player again (as the pairing succeeds), its last state goes
    // out as Jellyfin's cast player announces a connection's first one (getPlayerStateInternal with lastPlayerData
    // cleared sends 'statechange'), so the playing bar and Remote Control show what plays.
    function castTakenBack(player) {
        setTimeout(function () {
            var last = player.lastPlayerData;
            if (foundPm.getCurrentPlayer() === player && last && last.NowPlayingItem && typeof player.getPlayerStateInternal === 'function') {
                player.lastPlayerData = null;
                player.getPlayerStateInternal(last);
            }
        }, 0);
    }

    // Jellyfin refused: the pairing as it should have gone.
    function repairPair(player, cast, pair, args, refusal) {
        if (castSessionAlive(cast)) {
            castTakenBack(player);
            applied('cast-repair', 'took the Chromecast back as the player: its session from before was still connected');
            return Promise.resolve();
        }
        if (typeof cast.sessionUpdateListener !== 'function') {
            return Promise.reject(refusal);
        }
        cast.sessionUpdateListener(false);
        applied('cast-repair', 'cleared a Chromecast session that had ended, and asked for a Chromecast again');
        return pair.apply(player, args);
    }

    function hookCastRepair(player) {
        if (player.__wcfRepair || typeof player.tryPair !== 'function') {
            return;
        }
        player.__wcfRepair = true;
        var pair = player.tryPair;
        player.tryPair = keepMarks(function () {
            var self = this, args = arguments, cast = this._castPlayer;
            if (!cast || cast.deviceState !== CAST_ACTIVE || !foundPm || foundPm.getCurrentPlayer() === this) {
                // no session from before, or the Chromecast is the player already: not this bug's
                return pair.apply(this, args);
            }
            var asked = false;
            var result = whileSwapped(cast, 'launchApp', function (launch) {
                return function () {
                    asked = true;
                    return launch.apply(this, arguments);
                };
            }, function () {
                return pair.apply(self, args);
            });
            if (asked || !result || typeof result.then !== 'function') {
                evidence('cast-repair', 'clean', 'Jellyfin asked for a Chromecast with its session from before still set');
                return result;
            }
            return result.then(function (value) {
                evidence('cast-repair', 'clean', 'Jellyfin paired the Chromecast with its session from before still set');
                return value;
            }, function (e) {
                if (!bug('cast-repair', 'Jellyfin refused to pair the Chromecast while its session from before was ' + (castSessionAlive(cast) ? 'still connected' : 'no longer connected'))) {
                    throw e;
                }
                return repairPair(self, cast, pair, args, e);
            });
        }, pair);
    }

    FIXES['cast-repair'] = function () {
        // found, foundPm says whether the Chromecast is the active player
        withPlaybackManager(noop);
        withCastPlayer(hookCastRepair);
    };

    // ================================================================== fix: parental-refusal: jellyfin #17740, jellyfin-web #4447
    //
    // Every web client: once a signed-in user's access schedule has ended (Dashboard › Users › Parental Control), pages
    // come up empty ("Nothing here") or keep loading, through reloads, and nothing says why. The server refuses every
    // request of theirs with a bare 403. jellyfin-web signs the user out with "Access is currently restricted" only for a
    // 403 carrying X-Application-Error-Code: ParentalControl (appRouter.onRequestFail, on its API client's requestfail
    // event), and only jellyfin-apiclient's own requests (fetch) raise that event, not the SDK's (axios,
    // XMLHttpRequest), which load most of 12.x's pages. And the message never shows: showForcedLogoutMessage hands its
    // timer onForcedLogoutMessageTimeout unbound, which then reads forcedLogoutMsg off window and finds nothing.
    // The fix's part on the server (Web/ParentalRefusal.cs) puts that header on such refusals. Here, a refusal carrying
    // it that jellyfin-web wasn't told of (an SDK request's) is passed to the API client's requestfail through
    // jellyfin-web's own Events, as jellyfin-apiclient passes its own, so the first refused request signs the user out:
    // once for a burst of refused requests (2 s), not on the sign-in pages (jellyfin-web ignores it there), and not for a
    // refusal the API client told of itself (its own requests: a listener of ours on that event hears them, and fetch's
    // answer reaches us before the API client's handler, so the listener is in place by then). And the router's message
    // function is wrapped on the router before jellyfin-web is told of a refusal (the same moment): Jellyfin's runs as
    // its timer calls it, then a message it left set aside is shown with that same function, called on the router.
    // Checking: on the server, a schedule refusal without the code is the bug and one Jellyfin marked itself a clean
    // pass. Here, jellyfin-web leaving an SDK refusal unanswered for a second, or its message unshown, is the bug too,
    // so a Jellyfin that fixed only the server keeps the fix; nothing here is a clean pass. Watching (off): the same is
    // reported, and repaired from then on. Devices report while refused: the plugin's report endpoints ignore schedules.
    var PARENTAL_CONTROL = 'ParentalControl';
    // appRouter's PUBLIC_PATHS: where jellyfin-web ignores the refusal (signing in, the start wizard)
    var PUBLIC_ROUTES = ['/addserver', '/selectserver', '/login', '/forgotpassword', '/forgotpasswordpin', '/wizardremoteaccess', '/wizardfinish', '/wizardlibrary', '/wizardsettings', '/wizardstart', '/wizarduser'];
    var REFUSAL_EVERY = 2000; // one sign-out for the refused requests of a page
    var REFUSAL_ANSWERED = 1000; // checking or watching: jellyfin-web's own time to answer an SDK refusal
    var refusalToldAt = 0; // when jellyfin-web was last told of a ParentalControl refusal (by the API client or us)

    // On the API client's requestfail, from jellyfin-apiclient's own requests, jellyfin-web, or this fix.
    function refusalHeard(e, data) {
        if (data && data.status === 403 && data.errorCode === PARENTAL_CONTROL) {
            refusalToldAt = Date.now();
        }
    }

    // The router (window.Emby.Page): showForcedLogoutMessage hands its timer this.onForcedLogoutMessageTimeout, here the
    // wrapper (set on the router itself), whichever way it is called. A message still set aside after Jellyfin's own
    // function ran was never shown.
    function hookMessage(router) {
        var show = router && router.onForcedLogoutMessageTimeout;
        if (typeof show !== 'function' || router.__wcfMessage) {
            return;
        }
        router.__wcfMessage = true;
        afterMethod(router, 'onForcedLogoutMessageTimeout', null, function () {
            var msg = router.forcedLogoutMsg;
            if (!msg || typeof msg !== 'string' || !bug('parental-refusal', 'jellyfin-web set its "access restricted" message aside and never showed it')) {
                return; // shown, or none set aside
            }
            show.call(router);
            applied('parental-refusal', 'showed jellyfin-web\'s "access restricted" message, which it never showed');
        });
    }

    // Every request's answer; ours to look at when it is a 403 carrying ParentalControl from the server the API client
    // talks to.
    function requestRefused(noted, status, header, method, url) {
        var client = window.ApiClient, ev = window.Events, address = null;
        if (status !== 403 || header('X-Application-Error-Code') !== PARENTAL_CONTROL || !client || !ev || typeof ev.trigger !== 'function') {
            return;
        }
        try {
            address = new URL(url, document.baseURI || window.location.href);
        } catch (e) { /* not an address */ }
        if (!address || serverPath(address.href, true) === null) {
            return; // another server's
        }
        if (!client.__wcfRefusalHeard) {
            client.__wcfRefusalHeard = true;
            onPlaybackEvent(client, 'requestfail', refusalHeard);
        }
        hookMessage(window.Emby && window.Emby.Page);
        var what = method + ' ' + address.pathname;
        setTimeout(function () {
            judgeRefusal(client, url, what);
        }, fixing('parental-refusal') ? 0 : REFUSAL_ANSWERED);
    }

    function judgeRefusal(client, url, what) {
        // Told since (the API client's own request: judged at most a second after it) or for another refused request of
        // the page, or on the sign-in pages (where a sign-out lands, should a timer of ours run late).
        if (Date.now() - refusalToldAt < REFUSAL_EVERY || PUBLIC_ROUTES.indexOf(routeOf(location.hash)) >= 0) {
            return;
        }
        if (!bug('parental-refusal', 'jellyfin-web didn\'t answer ' + what + ', refused by the access schedule')) {
            return;
        }
        try {
            window.Events.trigger(client, 'requestfail', [{ url: url, status: 403, errorCode: PARENTAL_CONTROL }]);
        } catch (e) {
            return; // a listener failed: jellyfin-web's to show
        } finally {
            refusalToldAt = Date.now();
        }
        applied('parental-refusal', 'signed out: the access schedule refused ' + what);
    }

    FIXES['parental-refusal'] = function () {
        onResponse(function () { return true; }, requestRefused); // before jellyfin-web's first request
    };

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
            var hidden = function () {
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

    // ================================================================== start
    Object.keys(FIXES).forEach(function (id) {
        if (on[id]) {
            try {
                FIXES[id]();
            } catch (e) {
                noteFailure(id + ' could not start: ' + message(e));
            }
        }
    });
    if (Object.keys(mode).some(checking)) {
        noteSignIns();
    }
    callEach(AFTER_START, [], 'the work after the start');
    document.addEventListener('visibilitychange', reportOnHide);
    if (startedAt !== null) {
        W.startMs = Math.round((perf.now() - startedAt) * 10) / 10;
    }
})();
