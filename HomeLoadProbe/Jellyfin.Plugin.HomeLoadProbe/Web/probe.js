/*
 * Home Load Probe (device side). Runs before jellyfin-web, watches the page load, and when the load ends on the home
 * screen and the screen has settled, reports the timings to the server (Dashboard › Home Load Probe). Measures only;
 * it changes nothing on the page apart from an optional note with the result.
 *
 * Times are milliseconds since the page started loading (performance.now()):
 *   fcp        first paint with content (Jellyfin's splash or shell)
 *   firstRow   the first card of a Jellyfin home row is on screen
 *   homeDone   the last change to the home rows (rows, cards, images fading in): the home screen is complete
 *   lcp        the largest image or text block painted
 *   audiobooksRows  the DogEar plugin's first card, when that plugin is active
 */
(function () {
    'use strict';
    if (window.__homeLoadProbe || !window.performance || !performance.now || !window.MutationObserver) {
        return;
    }

    var HOME = '.homeSectionsContainer';
    var QUIET_MS = 3000;   // no change to the home rows and no request ending for this long: settled
    var MAX_MS = 60000;    // give up on loads that never settle
    var P = window.__homeLoadProbe = { v: 1, t: {}, long: { count: 0, total: 0, max: 0 }, homeMuts: 0, state: 'watching' };
    var src = (document.currentScript && document.currentScript.src) || '';
    var showResult = !/[?&]show=0\b/.test(src);
    var now = function () { return performance.now(); };

    function observe(type, fn) {
        try {
            new PerformanceObserver(function (list) { list.getEntries().forEach(fn); }).observe({ type: type, buffered: true });
        } catch (e) { /* not supported by this browser */ }
    }
    observe('paint', function (e) { if (e.name === 'first-contentful-paint') { P.t.fcp = e.startTime; } });
    observe('largest-contentful-paint', function (e) { if (P.state === 'watching') { P.t.lcp = e.startTime; } });
    observe('longtask', function (e) {
        if (P.state === 'watching') {
            P.long.count++;
            P.long.total += e.duration;
            P.long.max = Math.max(P.long.max, e.duration);
        }
    });

    var mo = new MutationObserver(function (recs) {
        if (P.state !== 'watching') {
            return;
        }
        var t = now(), home = false;
        for (var i = 0; i < recs.length && !home; i++) {
            var n = recs[i].target;
            n = n.nodeType === 1 ? n : n.parentElement;
            home = !!(n && n.closest && n.closest(HOME));
        }
        if (home) {
            P.t.homeDone = t;
            P.homeMuts++;
        }
        if (P.t.firstRow == null && document.querySelector(HOME + ' .card:not(.abp-card)')) {
            P.t.firstRow = t;
        }
        if (P.t.audiobooksRows == null && (home || P.t.firstRow != null) && document.querySelector(HOME + ' .abp-card')) {
            P.t.audiobooksRows = t;
        }
    });
    mo.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'src'] });

    function onHome() {
        var h = location.hash || '';
        return h === '' || h === '#/' || h === '#!/' || /^#!?\/home(\.html)?(\?(?!.*\btab=[1-9]).*)?$/.test(h);
    }

    function stop(state) {
        P.state = state;
        mo.disconnect();
        clearInterval(timer);
    }

    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden' && P.state === 'watching') {
            stop('hidden'); // background tabs and apps run throttled: the times would mean nothing
        }
    });
    if (document.visibilityState === 'hidden') {
        stop('hidden');
        return;
    }

    var started = now();
    var timer = setInterval(function () {
        var t = now();
        if (window.ApiClient && !onHome()) {
            stop('left home'); // a sign-in page, a link straight to another page, or the user moved on
            return;
        }
        var lastEnd = 0;
        performance.getEntriesByType('resource').forEach(function (e) {
            if (!/HomeLoadProbe\//.test(e.name)) {
                lastEnd = Math.max(lastEnd, e.responseEnd);
            }
        });
        var home = document.querySelector(HOME);
        var quiet = t - Math.max(P.t.homeDone || 0, lastEnd);
        if (P.t.firstRow != null && home && home.offsetParent !== null && quiet >= QUIET_MS) {
            stop('done');
            finish(t - quiet);
        } else if (t - started > MAX_MS) {
            stop('timeout');
        }
    }, 500);

    function kind(e) {
        var u = e.name;
        if (/\/Audiobooks\//i.test(u)) {
            return 'audiobooks';
        }
        if (/\/Images\//i.test(u) || e.initiatorType === 'img') {
            return 'images';
        }
        return e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest' ? 'api' : 'files';
    }

    function shortPath(u) {
        return u.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/[0-9a-f]{32}|[0-9a-f-]{36}/gi, '{id}').replace(/([?&](api_key|ApiKey|v|ts|tag)=)[^&]*/gi, '$1…').slice(0, 90);
    }

    function client() {
        var ua = navigator.userAgent || '';
        var chrome = /Chrome\/(\d+)/.exec(ua);
        var b = /; wv\)/.test(ua) && chrome ? ['', 'WebView', chrome[1]] : /(Edg|OPR|SamsungBrowser|Firefox)\/(\d+)/.exec(ua) || /(Chrome|Version)\/(\d+)/.exec(ua);
        var os = /Android [\d.]+/.exec(ua) || /iPhone OS [\d_]+|iPad|Windows NT [\d.]+|Mac OS X [\d_]+|CrOS|Linux/.exec(ua);
        var model = /Android [\d.]+; ([^;)]+?)(?: Build[^;)]*)?[;)]/.exec(ua);
        var layout = (/\blayout-(\w+)/.exec(document.documentElement.className) || [])[1] || '';
        var c = navigator.connection || {};
        return {
            app: !!window.NativeShell,
            layout: layout,
            browser: b ? (b[1] === 'Version' ? (/Android/.test(ua) ? 'WebView' : 'Safari') : b[1]) + ' ' + b[2] : '',
            os: os ? os[0].replace(/_/g, '.').replace('Windows NT 10.0', 'Windows 10/11') : '',
            model: model && model[1] !== 'K' ? model[1] : '',
            screen: window.innerWidth + 'x' + window.innerHeight + '@' + (Math.round((window.devicePixelRatio || 1) * 100) / 100),
            cores: navigator.hardwareConcurrency || null,
            memoryGB: navigator.deviceMemory || null,
            network: c.effectiveType || null
        };
    }

    function finish(settledAt) {
        var res = performance.getEntriesByType('resource').filter(function (e) { return e.startTime <= settledAt && !/HomeLoadProbe\//.test(e.name); });
        var req = {}, cached = 0, files = 0;
        var audiobooks = [];
        res.forEach(function (e) {
            var k = kind(e);
            var r = req[k] = req[k] || { n: 0, kb: 0, busyMs: 0, lastEnd: 0 };
            r.n++;
            r.kb += (e.transferSize || 0) / 1024;
            r.busyMs += e.duration;
            r.lastEnd = Math.max(r.lastEnd, e.responseEnd);
            if (k === 'files') {
                files++;
                if (!e.transferSize && e.decodedBodySize) {
                    cached++;
                }
            }
            if (k === 'audiobooks') {
                audiobooks.push({ path: shortPath(e.name), start: Math.round(e.startTime), end: Math.round(e.responseEnd), kb: Math.round((e.transferSize || 0) / 102.4) / 10 });
            }
        });
        Object.keys(req).forEach(function (k) {
            var r = req[k];
            r.kb = Math.round(r.kb);
            r.busyMs = Math.round(r.busyMs);
            r.lastEnd = Math.round(r.lastEnd);
        });
        var nav = performance.getEntriesByType('navigation')[0] || {};
        var round = function (x) { return x == null ? null : Math.round(x); };
        var abp = window.__audiobooksPlugin;
        var sample = {
            v: 1,
            page: 'home',
            client: client(),
            cache: files ? (cached / files >= 0.8 ? 'warm' : cached / files <= 0.2 ? 'cold' : 'mixed') : null,
            audiobooks: { active: !!abp, version: abp ? abp.version : null, requests: audiobooks },
            t: {
                pageLoaded: round(nav.responseEnd),
                domReady: round(nav.domContentLoadedEventEnd),
                fcp: round(P.t.fcp),
                firstRow: round(P.t.firstRow),
                audiobooksRows: round(P.t.audiobooksRows),
                homeDone: round(P.t.homeDone),
                lcp: round(P.t.lcp)
            },
            long: { count: P.long.count, totalMs: round(P.long.total), maxMs: round(P.long.max) },
            req: req,
            rows: document.querySelectorAll(HOME + ' > .verticalSection').length,
            cards: document.querySelectorAll(HOME + ' .card').length
        };
        P.sample = sample;
        send(sample, 0);
    }

    function send(sample, attempt) {
        var c = window.ApiClient;
        if (!c || !c.accessToken || !c.accessToken()) {
            if (attempt < 20) {
                setTimeout(function () { send(sample, attempt + 1); }, 1000);
            }
            return;
        }
        var body = JSON.stringify(sample);
        var done = function () {
            P.state = 'sent';
            note(sample);
        };
        var failed = function (e) { P.state = 'send failed'; P.error = String(e); };
        if (typeof c.ajax === 'function') {
            c.ajax({ type: 'POST', url: c.getUrl('HomeLoadProbe/Samples'), data: body, contentType: 'application/json' }).then(done, failed);
        } else {
            fetch(c.getUrl('HomeLoadProbe/Samples'), { method: 'POST', body: body, headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Token="' + c.accessToken() + '"' } })
                .then(function (r) { if (r.ok) { done(); } else { failed(r.status); } }, failed);
        }
    }

    function note(sample) {
        if (!showResult) {
            return;
        }
        var s = function (ms) { return ms == null ? '–' : (ms / 1000).toFixed(1) + ' s'; };
        var el = document.createElement('div');
        el.textContent = 'Home loaded in ' + s(sample.t.homeDone) + ' (first row ' + s(sample.t.firstRow) + ')' +
            (sample.audiobooks.active ? ', with DogEar' : ', without DogEar') + ' · saved';
        el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;left:50%;bottom:calc(5.5em + env(safe-area-inset-bottom, 0px));transform:translateX(-50%);z-index:99999;' +
            'background:rgba(20,20,20,.92);color:#fff;padding:.6em 1em;border-radius:.4em;font-size:.9em;box-shadow:0 2px 8px rgba(0,0,0,.4);' +
            'pointer-events:none;max-width:90vw;text-align:center;transition:opacity .4s;';
        document.body.appendChild(el);
        setTimeout(function () { el.style.opacity = '0'; }, 4500);
        setTimeout(function () { el.remove(); }, 5000);
    }
})();
